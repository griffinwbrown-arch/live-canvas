import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const helperBuild = path.join(root, 'scripts', 'build-input.mjs')
if (existsSync(helperBuild)) {
  const { buildInput } = await import(pathToFileURL(helperBuild))
  await buildInput()
}

const port = 18444
const server = await createServer({ root, server: { port } })
await server.listen()
let app

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return +(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2).toFixed(1)
}

try {
  app = await electron.launch({
    args: ['.', '--test'],
    env: { ...process.env, LIVE_CANVAS_DEV: `http://127.0.0.1:${port}` },
  })
  const page = await findEditorWindow(app)
  await page.waitForSelector('.tl-canvas')
  await app.evaluate(async ({ BrowserWindow, desktopCapturer, screen }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.getTitle() === 'Live Canvas')
      .showInactive()
    const { x, y } = screen.getPrimaryDisplay().workArea
    for (const [index, color] of ['#b14228', '#2563a6'].entries()) {
      const win = new BrowserWindow({
        x: x + 20 + index * 370,
        y: y + 30,
        width: 350 + index * 12,
        height: 250,
        frame: false,
        alwaysOnTop: true,
        show: false,
        webPreferences: { backgroundThrottling: false },
      })
      const html = `<title>Window capture fixture ${index + 1}</title><body style="background:${color}"></body>`
      await win.loadURL('data:text/html,' + encodeURIComponent(html))
      win.showInactive()
    }
    globalThis.benchmarkWindowProbes = []
    const getSources = desktopCapturer.getSources.bind(desktopCapturer)
    desktopCapturer.getSources = async (options) => {
      if (options.types.length !== 1 || options.types[0] !== 'window') return getSources(options)
      const start = performance.now()
      try {
        return await getSources(options)
      } finally {
        globalThis.benchmarkWindowProbes.push(performance.now() - start)
      }
    }
  })
  await page.evaluate(() => {
    const samples = (window.benchmarkWindowSamples = [])
    const pending = new WeakMap()
    let clickAt
    document.addEventListener(
      'pointerup',
      (event) => {
        if (event.target.closest('.source-grid button')) clickAt = performance.now()
      },
      true,
    )
    const media = navigator.mediaDevices
    const getDisplayMedia = media.getDisplayMedia.bind(media)
    media.getDisplayMedia = async (constraints) => {
      const started = clickAt
      const requested = performance.now()
      const stream = await getDisplayMedia(constraints)
      pending.set(stream, { started, requested, created: performance.now() })
      return stream
    }
    const play = HTMLVideoElement.prototype.play
    HTMLVideoElement.prototype.play = async function (...args) {
      await play.apply(this, args)
      const record = pending.get(this.srcObject)
      if (!record) return
      pending.delete(this.srcObject)
      const ready = performance.now()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const context = canvas.getContext('2d')
      context.drawImage(this, this.videoWidth / 2, this.videoHeight / 2, 1, 1, 0, 0, 1, 1)
      const color = [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)]
      samples.push({
        selectionMs: record.requested - record.started,
        streamMs: record.created - record.requested,
        firstFrameMs: ready - record.started,
        color,
      })
    }
  })

  for (let i = 0; i < 6; i++) {
    await page.getByRole('button', { name: 'Source options' }).click()
    await page.getByRole('button', { name: 'Choose screen or window' }).click()
    const title = `Window capture fixture ${(i % 2) + 1}`
    await page.locator('.source-grid button').filter({ hasText: title }).click()
    await page.waitForFunction((count) => window.benchmarkWindowSamples.length === count, i + 1)
    await page.locator('.source-grid').waitFor({ state: 'detached' })
  }
  const samples = await page.evaluate(() => window.benchmarkWindowSamples)
  const scans = await app.evaluate(() => globalThis.benchmarkWindowProbes)
  for (const [index, sample] of samples.entries()) {
    const [r, , b] = sample.color
    assert.ok(index % 2 ? b > r + 25 : r > b + 25, `Unexpected captured color ${sample.color}`)
    assert.ok(Number.isFinite(sample.firstFrameMs))
  }
  const firstTitle = 'Window capture fixture 1'
  const getListedFixture = () =>
    page.evaluate(
      async (title) => (await window.desktop.sources()).find((s) => s.name === title),
      firstTitle,
    )
  const staleFixture = await getListedFixture()
  let selectionChecks
  if (staleFixture?.offer !== undefined) {
    const listedFixture = await getListedFixture()
    const select = ({ id, offer }) =>
      page.evaluate(({ id, offer }) => window.desktop.selectSource(id, offer), { id, offer })
    await assert.rejects(select(staleFixture), /current source list/)
    await app.evaluate(({ BrowserWindow }, title) => {
      BrowserWindow.getAllWindows()
        .find((win) => win.getTitle() === title)
        .setTitle('Renamed capture fixture')
    }, firstTitle)
    await assert.rejects(select(listedFixture), /selected window changed/)
    await app.evaluate(({ BrowserWindow }, title) => {
      BrowserWindow.getAllWindows()
        .find((win) => win.getTitle() === 'Renamed capture fixture')
        .setTitle(title)
    }, firstTitle)

    await page.getByRole('button', { name: 'Source options' }).click()
    await page.getByRole('button', { name: 'Choose screen or window' }).click()
    const closedChoice = page.locator('.source-grid button').filter({ hasText: firstTitle })
    await closedChoice.waitFor()
    await app.evaluate(({ BrowserWindow }, title) => {
      BrowserWindow.getAllWindows()
        .find((win) => win.getTitle() === title)
        .destroy()
    }, firstTitle)
    await closedChoice.click()
    await page.getByText(/window is no longer available|source is no longer available/i).waitFor()
    await page.locator('.source-grid').waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => window.benchmarkWindowSamples.length), samples.length)

    const remaining = await page.evaluate(async () =>
      (await window.desktop.sources()).find((source) => source.name === 'Window capture fixture 2'),
    )
    const precedingScans = await app.evaluate(() => globalThis.benchmarkWindowProbes.length)
    await select({ id: remaining.id })
    assert.equal(
      await app.evaluate(() => globalThis.benchmarkWindowProbes.length),
      precedingScans + 1,
    )
    selectionChecks = ['replaced offer', 'renamed window', 'closed window', 'full scan fallback']
  }
  const warm = samples.slice(1)
  console.log(
    JSON.stringify({
      root,
      first: samples[0],
      medians: Object.fromEntries(
        ['selectionMs', 'streamMs', 'firstFrameMs'].map((key) => [
          key,
          median(warm.map((row) => row[key])),
        ]),
      ),
      windowOnlyScans: scans.length,
      windowScanMedianMs: scans.length ? median(scans) : null,
      selectionChecks,
      samples,
    }),
  )
} finally {
  await app?.close()
  await server.close()
}
