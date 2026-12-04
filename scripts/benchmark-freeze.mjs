import assert from 'node:assert/strict'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const port = 18447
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
  await app.evaluate(({ BrowserWindow, ipcMain }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.getTitle() === 'Live Canvas')
      .showInactive()
    for (const channel of ['sources', 'select-source']) ipcMain.removeHandler(channel)
    ipcMain.handle('sources', () => [{ id: 'screen:synthetic', name: 'Freeze fixture' }])
    ipcMain.handle('select-source', () => {})
  })
  await page.evaluate(() => {
    const source = document.createElement('canvas')
    source.width = 3840
    source.height = 2160
    const context = source.getContext('2d', { alpha: false })
    context.fillStyle = '#536f8f'
    context.fillRect(0, 0, source.width, source.height)
    const stream = source.captureStream(30)
    const stats = (window.freezeBenchmark = {
      video: null,
      sourceTicks: 0,
      timings: [],
      resumeFrames: [],
    })
    setInterval(() => {
      const index = ++stats.sourceTicks
      context.fillStyle = `rgb(${index % 255},80,110)`
      context.fillRect(0, 0, 500, 400)
    }, 1000 / 30)
    navigator.mediaDevices.getDisplayMedia = async () => stream
    const play = HTMLVideoElement.prototype.play
    HTMLVideoElement.prototype.play = function (...args) {
      if (this.srcObject === stream) stats.video = this
      return play.apply(this, args)
    }
    let pending
    const drawImage = CanvasRenderingContext2D.prototype.drawImage
    CanvasRenderingContext2D.prototype.drawImage = function (image, ...args) {
      const measure = pending?.action === 'Freeze' && image === stats.video
      const start = measure ? performance.now() : 0
      const result = drawImage.call(this, image, ...args)
      if (measure) pending.copyMs = performance.now() - start
      return result
    }
    document.addEventListener(
      'pointerup',
      (e) => {
        const action = e.target.closest('button')?.getAttribute('aria-label')
        if (action !== 'Freeze' && action !== 'Resume') return
        const start = performance.now()
        pending = { action, start }
        if (action === 'Resume')
          stats.video.requestVideoFrameCallback(() =>
            stats.resumeFrames.push(performance.now() - start),
          )
      },
      true,
    )
    const status = document.querySelector('[role="status"]')
    new MutationObserver(() => {
      if (!pending) return
      const label = status.textContent
      const completed =
        pending.action === 'Freeze'
          ? label.startsWith('Frozen.')
          : label.startsWith('Live picture resumed.')
      if (!completed) return
      stats.timings.push({
        action: pending.action,
        updateMs: performance.now() - pending.start,
        copyMs: pending.copyMs ?? null,
      })
      pending = null
    }).observe(status, { childList: true, characterData: true, subtree: true })
  })

  await page.getByRole('button', { name: 'Choose screen', exact: true }).click()
  await page.getByRole('button', { name: 'Freeze fixture', exact: true }).click()
  await page.locator('.mode-button.live').waitFor()
  assert.deepEqual(
    await page.evaluate(() => [
      window.freezeBenchmark.video.videoWidth,
      window.freezeBenchmark.video.videoHeight,
    ]),
    [3840, 2160],
  )

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const tasks = async () =>
    (await cdp.send('Performance.getMetrics')).metrics.find(({ name }) => name === 'TaskDuration')
      .value
  const holds = []
  for (let trial = 0; trial < 5; trial++) {
    await page.getByRole('button', { name: 'Freeze', exact: true }).click()
    await page.getByRole('button', { name: 'Resume', exact: true }).waitFor()
    const taskStart = await tasks()
    const held = await page.evaluate(async () => {
      const { video } = window.freezeBenchmark
      const frames = () => video.getVideoPlaybackQuality().totalVideoFrames
      const startFrames = frames()
      const startTicks = window.freezeBenchmark.sourceTicks
      await new Promise((resolve) => setTimeout(resolve, 800))
      return {
        frames: frames() - startFrames,
        ticks: window.freezeBenchmark.sourceTicks - startTicks,
      }
    })
    assert.ok(held.ticks >= 15, 'The source must keep producing frames during Freeze')
    holds.push({ ...held, rendererTaskMs: +(((await tasks()) - taskStart) * 1000).toFixed(1) })
    await page.getByRole('button', { name: 'Resume', exact: true }).click()
    await page.locator('.mode-button.live').waitFor()
    await page.waitForFunction(
      (count) => window.freezeBenchmark.resumeFrames.length === count,
      trial + 1,
    )
  }
  await cdp.detach()
  const totals = await page.evaluate(() =>
    window.freezeBenchmark.timings.map(({ action, updateMs, copyMs }) => ({
      action,
      updateMs: +updateMs.toFixed(2),
      copyMs: copyMs === null ? null : +copyMs.toFixed(2),
    })),
  )
  const resumeFramesMs = await page.evaluate(() =>
    window.freezeBenchmark.resumeFrames.map((duration) => +duration.toFixed(2)),
  )
  assert.equal(totals.length, 10)
  console.log(JSON.stringify({ root, holds, totals, resumeFramesMs }))
} finally {
  await app?.close()
  await server.close()
}
