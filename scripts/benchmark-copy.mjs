import assert from 'node:assert/strict'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
const dense = process.argv[3] === '--dense'
process.chdir(root)
const port = 18449
const server = await createServer({ root, server: { port, strictPort: true } })
await server.listen()
let app

try {
  app = await electron.launch({
    args: ['.', '--test'],
    env: { ...process.env, LIVE_CANVAS_DEV: `http://127.0.0.1:${port}` },
  })
  const page = await findEditorWindow(app)
  await page.waitForSelector('.tl-canvas')
  await app.evaluate(({ BrowserWindow, clipboard, nativeImage }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.getTitle() === 'Live Canvas')
      .showInactive()
    const decode = nativeImage.createFromBuffer.bind(nativeImage)
    const stats = (globalThis.clipboardBenchmark = { decodes: 0, gapMs: 0 })
    nativeImage.createFromBuffer = (...args) => {
      stats.decodes++
      return decode(...args)
    }
    // Stop just before Windows' clipboard write. Verify the picture that would have reached it.
    clipboard.write = async ([item]) => {
      stats.stop()
      stats.bytes = await (await item.getType('image/png')).arrayBuffer()
    }
    stats.inspect = () => {
      const image = decode(Buffer.from(stats.bytes))
      const { width, height } = image.getSize()
      const offset = 4 * (width + 1)
      return { width, height, pixel: [...image.toBitmap().subarray(offset, offset + 4)] }
    }
  })

  await page.evaluate((dense) => {
    const canvas = document.createElement('canvas')
    canvas.width = 3840
    canvas.height = 2160
    const ctx = canvas.getContext('2d', { alpha: false })
    ctx.fillStyle = '#c7d8ed'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.font = '42px "Segoe UI"'
    for (let i = 0; i < 105; i++) {
      ctx.fillStyle = i % 2 ? '#122a46' : '#515d76'
      ctx.fillText(`4K Copy fixture ${i}`, 40 + (i % 7) * 520, 110 + Math.floor(i / 7) * 130)
    }
    if (dense) {
      const texture = ctx.createImageData(760, 500)
      let state = 251566
      for (let offset = 0; offset < texture.data.length; offset += 4) {
        state ^= state << 13
        state ^= state >>> 17
        state ^= state << 5
        texture.data[offset] = state & 255
        texture.data[offset + 1] = (state >>> 8) & 255
        texture.data[offset + 2] = (state >>> 16) & 255
        texture.data[offset + 3] = 255
      }
      ctx.putImageData(texture, 2800, 1250)
    }
    window.prepareCopyFixture = async (value) => {
      ctx.fillStyle = `rgb(${value},132,210)`
      ctx.fillRect(0, 0, 50, 50)
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
      window.copyFixture = await blob.arrayBuffer()
    }
  }, dense)
  const samples = []
  for (let trial = 0; trial < 8; trial++) {
    const marker = 80 + trial
    await page.evaluate((value) => window.prepareCopyFixture(value), marker)
    await app.evaluate(() => {
      const stats = globalThis.clipboardBenchmark
      stats.decodes = 0
      stats.gapMs = 0
      let previous = performance.now()
      const tick = () => {
        const now = performance.now()
        stats.gapMs = Math.max(stats.gapMs, now - previous)
        previous = now
      }
      const timer = setInterval(tick, 1)
      stats.stop = () => {
        clearInterval(timer)
        tick()
      }
    })
    const ipcMs = await page.evaluate(async () => {
      const started = performance.now()
      await window.desktop.copy(window.copyFixture)
      return performance.now() - started
    })
    const result = await app.evaluate(() => {
      const { inspect, gapMs, decodes, bytes } = globalThis.clipboardBenchmark
      return { image: inspect(), gapMs, decodes, bytes: bytes.byteLength }
    })
    assert.deepEqual(result.image, { width: 3840, height: 2160, pixel: [210, 132, marker, 255] })
    samples.push({ ...result, ipcMs: +ipcMs.toFixed(1), gapMs: +result.gapMs.toFixed(1) })
  }
  const median = (values) =>
    +values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(1)
  const warm = samples.slice(1)
  console.log(
    JSON.stringify({
      root,
      dense,
      preClipboardMs: median(warm.map((sample) => sample.ipcMs)),
      maximumMainThreadTimerGapMs: median(warm.map((sample) => sample.gapMs)),
      samples,
    }),
  )
} finally {
  await app?.close()
  await server.close()
}
