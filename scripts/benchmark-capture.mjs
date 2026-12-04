import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const port = 18439
const server = await createServer({ root, server: { port } })
await server.listen()
let app

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return +(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2).toFixed(1)
}

try {
  const launchStartedAt = performance.now()
  app = await electron.launch({
    args: ['.', '--test'],
    env: { ...process.env, LIVE_CANVAS_DEV: `http://127.0.0.1:${port}` },
  })
  const page = await findEditorWindow(app)
  await page.waitForSelector('.tl-canvas')
  const editorReadyMs = performance.now() - launchStartedAt
  await app.evaluate(async ({ app, BrowserWindow, desktopCapturer, ipcMain, screen }) => {
    const main = BrowserWindow.getAllWindows().find((win) => win.getTitle() === 'Live Canvas')
    main.showInactive()
    const fixture = new BrowserWindow({
      ...screen.getPrimaryDisplay().bounds,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
    })
    await fixture.loadURL(
      `data:text/html,${encodeURIComponent(
        '<title>Live Canvas capture benchmark fixture</title><style>body{margin:0;background:repeating-linear-gradient(45deg,#4c6593 0 70px,#98bbca 70px 140px)}</style>',
      )}`,
    )
    fixture.showInactive()
    globalThis.benchmarkPickerShows = []
    globalThis.benchmarkCaptureCommits = []
    globalThis.benchmarkMetadataCalls = []
    const watchPicker = (win) => {
      win.on('show', () => {
        if (win.webContents.getURL().endsWith('/crop.html')) {
          globalThis.benchmarkPickerShows.push(performance.timeOrigin + performance.now())
        }
      })
    }
    BrowserWindow.getAllWindows().forEach(watchPicker)
    app.on('browser-window-created', (_event, win) => watchPicker(win))
    ipcMain.prependListener('crop-commit', () => {
      globalThis.benchmarkCaptureCommits.push(performance.timeOrigin + performance.now())
    })
    const getSources = desktopCapturer.getSources.bind(desktopCapturer)
    desktopCapturer.getSources = async (options) => {
      if (options.thumbnailSize?.width !== 0) return getSources(options)
      const start = performance.timeOrigin + performance.now()
      try {
        return await getSources(options)
      } finally {
        globalThis.benchmarkMetadataCalls.push({
          start,
          end: performance.timeOrigin + performance.now(),
        })
      }
    }
  })
  await page.evaluate(() => {
    const samples = []
    const views = []
    window.captureBenchmarkSamples = samples
    window.captureBenchmarkViews = views
    const requests = new WeakMap()
    const time = () => performance.timeOrigin + performance.now()
    let captureMessage
    let lastView
    window.desktop.onCapture(() => {
      captureMessage = time()
    })
    const recordView = (key) => {
      if (key === lastView) return
      lastView = key
      if (captureMessage === undefined) return
      views.push({ updated: time(), captureMessage })
      captureMessage = undefined
    }
    const picture = document.querySelector('.picture')
    if (picture instanceof HTMLCanvasElement) {
      const drawImage = CanvasRenderingContext2D.prototype.drawImage
      CanvasRenderingContext2D.prototype.drawImage = function (...args) {
        drawImage.apply(this, args)
        if (this.canvas === picture && args[0] instanceof HTMLVideoElement) {
          recordView(args.slice(1, 5).join(','))
        }
      }
    } else {
      const observer = new MutationObserver(() => {
        const transform = picture.style.getPropertyValue('--picture-transform')
        if (picture.querySelector('div:not([hidden]) video')) recordView(transform)
      })
      observer.observe(picture, { attributeFilter: ['style'] })
    }
    const media = navigator.mediaDevices
    const getDisplayMedia = media.getDisplayMedia.bind(media)
    media.getDisplayMedia = async (options) => {
      const request = { requested: time() }
      const stream = await getDisplayMedia(options)
      request.stream = time()
      requests.set(stream, request)
      return stream
    }
    const play = HTMLVideoElement.prototype.play
    HTMLVideoElement.prototype.play = async function (...args) {
      await play.apply(this, args)
      const request = requests.get(this.srcObject)
      if (request) {
        request.playing = time()
        request.dimensions = [this.videoWidth, this.videoHeight]
        samples.push(request)
        requests.delete(this.srcObject)
      }
    }
  })

  const pickerRequests = []
  for (let index = 0; index < 6; index++) {
    const pickerRequest = await page.evaluate(async () => {
      const time = performance.timeOrigin + performance.now()
      await window.desktop.cropScreen()
      return time
    })
    pickerRequests.push(pickerRequest)
    let picker
    for (let attempt = 0; attempt < 100; attempt++) {
      picker = app.windows().find((win) => !win.isClosed() && win.url().endsWith('/crop.html'))
      if (picker) break
      await delay(20)
    }
    assert.ok(picker, 'Expected the native region picker')
    await picker.waitForFunction(() => {
      const preview = document.querySelector('img')
      return !preview || preview.naturalWidth > 0
    })
    const { width, height } = await picker.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }))
    await picker.mouse.move(width * 0.2, height * 0.23)
    await picker.mouse.down()
    const right = index % 2 === 0 ? 0.6 : 0.75
    await picker.mouse.move(width * right, height * 0.63, { steps: 8 })
    await picker.mouse.up().catch((error) => {
      if (!picker.isClosed()) throw error
    })
    await page.waitForFunction(
      (count) => window.captureBenchmarkViews.length === count,
      index + 1,
      { polling: 20 },
    )
    await page.locator('.mode-button.live').waitFor()
  }

  const { samples, views } = await page.evaluate(() => ({
    samples: window.captureBenchmarkSamples,
    views: window.captureBenchmarkViews,
  }))
  const { pickerShows, commits, metadata } = await app.evaluate(() => ({
    pickerShows: globalThis.benchmarkPickerShows,
    commits: globalThis.benchmarkCaptureCommits,
    metadata: globalThis.benchmarkMetadataCalls,
  }))
  assert.equal(commits.length, views.length)
  assert.equal(pickerShows.length, pickerRequests.length)
  assert.ok(samples.length > 0 && samples.length <= views.length)
  const results = views.map((view, index) => {
    const commit = commits[index]
    const sample = samples.find((item) => item.playing >= commit && item.playing <= view.updated)
    if (sample) assert.ok(sample.dimensions.every((size) => size > 0))
    const metadataAfterRelease = metadata.reduce((total, call) => {
      const start = Math.max(call.start, commit)
      const end = Math.min(call.end, sample?.requested ?? view.captureMessage)
      return total + Math.max(0, end - start)
    }, 0)
    return Object.fromEntries(
      Object.entries({
        pickerVisibleMs: pickerShows[index] - pickerRequests[index],
        viewUpdatedMs: view.updated - commit,
        captureMessageMs: view.captureMessage - commit,
        metadataAfterReleaseMs: metadataAfterRelease,
        ...(sample && {
          firstFrameMs: sample.playing - commit,
          dispatchMs: sample.requested - commit,
          newStreamMs: sample.stream - sample.requested,
          playMs: sample.playing - sample.stream,
        }),
      }).map(([key, value]) => [key, +value.toFixed(1)]),
    )
  })
  const medians = {}
  for (const key of Object.keys(results[0])) {
    const warmSamples = results.slice(1).flatMap((row) => (key in row ? [row[key]] : []))
    if (warmSamples.length) medians[key] = median(warmSamples)
  }
  console.log(
    JSON.stringify({
      root,
      editorReadyMs: +editorReadyMs.toFixed(1),
      streamsStarted: samples.length,
      medians,
      samples: results,
    }),
  )
} finally {
  await app?.close()
  await server.close()
}
