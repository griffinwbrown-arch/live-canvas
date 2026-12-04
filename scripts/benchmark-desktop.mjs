import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const origin = 'http://127.0.0.1:18438'
const server = await createServer({ root, server: { port: 18438 } })
await server.listen()
let app

function summarize(samples) {
  const warm = samples.slice(1).sort((a, b) => a - b)
  const mid = Math.floor(warm.length / 2)
  const median = warm.length % 2 ? warm[mid] : (warm[mid - 1] + warm[mid]) / 2
  return {
    firstMs: +samples[0].toFixed(2),
    warmMedianMs: +median.toFixed(2),
    samplesMs: samples.map((time) => +time.toFixed(2)),
  }
}

try {
  app = await electron.launch({
    args: ['.', '--test'],
    env: { ...process.env, LIVE_CANVAS_DEV: origin },
  })
  const page = await findEditorWindow(app)
  await page.waitForSelector('.tl-canvas')
  await app.evaluate(({ BrowserWindow, desktopCapturer, nativeImage, screen }) => {
    const main = BrowserWindow.getAllWindows().find((win) => win.getTitle() === 'Live Canvas')
    main.showInactive()
    const width = 3840
    const height = 2160
    const pixels = Buffer.alloc(width * height * 4, 255)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = (y * width + x) * 4
        const panel = ((x >> 5) ^ (y >> 4)) & 15
        pixels[p] = 136 + 4 * panel
        pixels[p + 1] = 162 + 3 * panel
        pixels[p + 2] = 177 + 2 * panel
      }
    }
    const fixture = nativeImage.createFromBitmap(pixels, { width, height })
    if (fixture.isEmpty()) throw new Error('Could not create the synthetic screen thumbnail.')
    globalThis.desktopBenchmarkFixture = fixture
    const preview = fixture.resize({ width: 320, height: 180 })
    const syntheticSources = Array.from({ length: 24 }, (_, i) => ({
      id: `window:${i + 1}:0`,
      name: `Example window ${i + 1}`,
      display_id: '',
    }))
    const original = desktopCapturer.getSources.bind(desktopCapturer)
    globalThis.cropThumbnailRequests = 0
    globalThis.sourceThumbnailRequests = 0
    desktopCapturer.getSources = (options) => {
      if (
        options.types.length === 1 &&
        options.types[0] === 'screen' &&
        options.thumbnailSize.width > 0
      ) {
        globalThis.cropThumbnailRequests++
        return [
          {
            id: 'screen:synthetic:0',
            display_id: String(screen.getPrimaryDisplay().id),
            thumbnail: fixture,
          },
        ]
      }
      if (options.types.includes('screen') && options.types.includes('window')) {
        const withPreviews = options.thumbnailSize.width > 0
        if (withPreviews) globalThis.sourceThumbnailRequests++
        return syntheticSources.map((source) => ({
          ...source,
          thumbnail: withPreviews ? preview : null,
        }))
      }
      return original(options)
    }
  })

  const samples = []
  for (let i = 0; i < 9; i++) {
    const visible = app.evaluate(
      ({ BrowserWindow }) =>
        new Promise((resolve) => {
          const deadline = performance.now() + 5000
          const timer = setInterval(() => {
            const picker = BrowserWindow.getAllWindows().find(
              (win) => win.getTitle() === 'Select capture area',
            )
            if (!picker?.isVisible() && performance.now() < deadline) return
            clearInterval(timer)
            resolve(picker?.isVisible() ? performance.timeOrigin + performance.now() : null)
          }, 1)
        }),
    )
    const sentAt = await page.evaluate(() => {
      const start = performance.timeOrigin + performance.now()
      void window.desktop.cropScreen().catch((error) => {
        window.benchmarkPickerError = String(error)
      })
      return start
    })
    const shownAt = await visible
    if (!shownAt) {
      const error = await page.evaluate(() => window.benchmarkPickerError)
      const state = await app.evaluate(({ BrowserWindow }) => ({
        thumbnails: globalThis.cropThumbnailRequests,
        windows: BrowserWindow.getAllWindows().map((win) => [
          win.webContents.getURL(),
          win.isVisible(),
        ]),
      }))
      throw new Error(
        `Region picker did not show on request ${i + 1}: ${error || JSON.stringify(state)}`,
      )
    }
    const picker = app.windows().find((win) => win.url().endsWith('/crop.html'))
    assert.ok(picker)
    await picker.waitForFunction(() => {
      const preview = document.querySelector('img')
      return !preview || preview.naturalWidth > 0
    })
    samples.push(shownAt - sentAt)
    await picker.keyboard.press('Escape').catch((error) => {
      if (!picker.isClosed()) throw error
    })
    for (let attempt = 0; attempt < 100; attempt++) {
      const visible = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some(
          (win) => win.isVisible() && win.webContents.getURL().endsWith('/crop.html'),
        ),
      )
      if (!visible) break
      if (attempt === 99) throw new Error('Region picker did not close after Escape')
      await delay(20)
    }
  }
  console.log(
    JSON.stringify({
      root,
      workload: 'Region picker visibility',
      ...summarize(samples),
      thumbnailRequests: await app.evaluate(() => globalThis.cropThumbnailRequests),
    }),
  )

  await app.evaluate(({ ClipboardItem, clipboard }) => {
    const png = globalThis.desktopBenchmarkFixture.toPNG()
    const item = new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })
    clipboard.read = async () => [item]
  })
  await page.evaluate(() => {
    window.pasteMeasurements = []
    let start
    document.addEventListener(
      'click',
      (event) => {
        if (event.target.closest('button')?.textContent.includes('Paste screenshot'))
          start = performance.now()
      },
      true,
    )
    const status = document.querySelector('[role="status"]')
    new MutationObserver(() => {
      if (status.textContent.startsWith('Screenshot ready.') && start !== undefined) {
        window.pasteMeasurements.push(performance.now() - start)
        start = undefined
      }
    }).observe(status, { subtree: true, childList: true, characterData: true })
  })
  for (let index = 1; index <= 7; index++) {
    await page.getByRole('button', { name: 'Source options' }).click()
    await page.getByRole('button', { name: 'Paste screenshot' }).click()
    await page.waitForFunction((count) => window.pasteMeasurements.length === count, index)
    await page.getByText('Pasted screenshot', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Source options' }).click()
    await page.getByRole('button', { name: 'Whiteboard' }).click()
  }
  const paste = await page.evaluate(() => window.pasteMeasurements)
  console.log(JSON.stringify({ root, workload: 'Paste 4K PNG', ...summarize(paste) }))

  await page.evaluate(() => {
    window.sourceMeasurements = []
    let start
    document.addEventListener(
      'click',
      (event) => {
        if (event.target.closest('button')?.textContent.includes('Choose screen or window'))
          start = performance.now()
      },
      true,
    )
    new MutationObserver(() => {
      if (start !== undefined && document.querySelector('.source-grid button:not(:disabled)')) {
        window.sourceMeasurements.push(performance.now() - start)
        start = undefined
      }
    }).observe(document.body, { subtree: true, childList: true })
  })
  for (let index = 1; index <= 7; index++) {
    await page.getByRole('button', { name: 'Source options' }).click()
    await page.getByRole('button', { name: 'Choose screen or window' }).click()
    await page.waitForFunction((count) => window.sourceMeasurements.length === count, index)
    assert.equal(await page.locator('.source-grid button').count(), 24)
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
  }
  const chooser = await page.evaluate(() => window.sourceMeasurements)
  console.log(
    JSON.stringify({
      root,
      workload: '24-window chooser, first actionable source',
      ...summarize(chooser),
      thumbnailRequests: await app.evaluate(() => globalThis.sourceThumbnailRequests),
    }),
  )
} finally {
  await app?.close()
  await server.close()
}
