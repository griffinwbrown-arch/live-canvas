import assert from 'node:assert/strict'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const port = 18446
const server = await createServer({
  root,
  server: { port, strictPort: true },
  plugins: [
    {
      name: 'navigation-benchmark-fixtures',
      enforce: 'pre',
      transform(code, id) {
        if (!id.replaceAll('\\', '/').endsWith('/src/main.tsx')) return
        return `import { b64Vecs, createShapeId } from 'tldraw'\n${code.replace(
          'editor.current = ed',
          'editor.current = ed; window.navigationBenchmark = { editor: ed, state: () => state.current, b64Vecs, createShapeId }',
        )}`
      },
    },
  ],
})
await server.listen()
let app

try {
  app = await electron.launch({
    args: ['.', '--test'],
    env: { ...process.env, LIVE_CANVAS_DEV: `http://127.0.0.1:${port}` },
  })
  const page = await findEditorWindow(app)
  await page.waitForFunction(() => window.navigationBenchmark)
  await app.evaluate(({ BrowserWindow, ipcMain }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.getTitle() === 'Live Canvas')
      .showInactive()
    for (const channel of ['sources', 'select-source']) ipcMain.removeHandler(channel)
    ipcMain.handle('sources', () => [{ id: 'screen:synthetic', name: 'Navigation fixture' }])
    ipcMain.handle('select-source', () => {})
  })
  await page.evaluate(() => {
    const source = document.createElement('canvas')
    source.width = 1600
    source.height = 900
    const context = source.getContext('2d', { alpha: false })
    const stream = source.captureStream(30)
    let color = 0
    setInterval(() => {
      context.fillStyle = `rgb(${color++ % 255},165,125)`
      context.fillRect(0, 0, source.width, source.height)
    }, 1000 / 30)
    navigator.mediaDevices.getDisplayMedia = async () => stream
  })
  await page.getByRole('button', { name: 'Choose screen', exact: true }).click()
  await page.getByRole('button', { name: 'Navigation fixture', exact: true }).click()
  await page.locator('.mode-button.live').waitFor()
  const surface = page.locator('.stage')
  await surface.evaluate(() => {
    const fixture = window.navigationBenchmark
    const { editor, b64Vecs, createShapeId } = fixture
    const segment = {
      type: 'free',
      dim: 3,
      path: b64Vecs.encodePoints(
        Array.from({ length: 28 }, (_, i) => ({ x: i * 2, y: Math.sin(i * 0.35) * 7, z: 0.6 })),
        3,
      ),
    }
    editor.createShapes(
      Array.from({ length: 256 }, (_, i) => ({
        id: createShapeId(`navigation-${i}`),
        type: 'draw',
        x: 90 + (i % 16) * 82,
        y: 80 + Math.floor(i / 16) * 47,
        props: { isComplete: true, isPen: true, segments: [segment] },
      })),
    )
    const setCamera = editor.setCamera.bind(editor)
    const setCameraOptions = editor.setCameraOptions.bind(editor)
    editor.setCamera = (camera, options) => {
      if (fixture.trace && options?.force) fixture.trace.cameraWrites++
      return setCamera(camera, options)
    }
    editor.setCameraOptions = (options) => {
      if (fixture.trace) fixture.trace.optionWrites++
      return setCameraOptions(options)
    }
  })

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const taskDuration = async () =>
    (await cdp.send('Performance.getMetrics')).metrics.find(({ name }) => name === 'TaskDuration')
      .value
  const results = []
  for (let trial = 0; trial < 3; trial++) {
    await page.getByRole('button', { name: 'Reset view zoom', exact: true }).click()
    const before = await taskDuration()
    const result = await surface.evaluate(async (stage) => {
      const { canvasView, navigateView } = await import('/src/geometry.mjs')
      const { editor, state } = window.navigationBenchmark
      const fraction = stage.getBoundingClientRect()
      const { width, height, left, top } = fraction
      const { crop, size, view } = state()
      let expectedView = view
      const trace = { cameraWrites: 0, optionWrites: 0 }
      window.navigationBenchmark.trace = trace
      const channel = new MessageChannel()
      let resolveYield
      channel.port1.onmessage = () => resolveYield()
      const nextTask = () =>
        new Promise((resolve) => {
          resolveYield = resolve
          channel.port2.postMessage(null)
        })
      const paint = () => new Promise((resolve) => requestAnimationFrame(resolve))
      const start = performance.now()
      for (let group = 0; group < 24; group++) {
        for (let sample = 0; sample < 5; sample++) {
          const location = {
            x: width * (0.35 + (sample % 3) * 0.13),
            y: height * (0.42 + (group % 2) * 0.12),
          }
          const deltaY = sample % 2 ? 2 : -4
          const event = new WheelEvent('wheel', {
            deltaY,
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
            clientX: location.x + left,
            clientY: location.y + top,
          })
          stage.dispatchEvent(event)
          const anchor = { x: event.clientX - left, y: event.clientY - top }
          const next = navigateView(
            expectedView,
            size.w,
            size.h,
            width,
            height,
            Math.exp(-deltaY * 0.005),
            anchor,
          )
          expectedView = canvasView(size.w, size.h, crop, width, height, false, next)
          await nextTask()
        }
        await paint()
      }
      await paint()
      await paint()
      const elapsedMs = performance.now() - start
      delete window.navigationBenchmark.trace
      channel.port1.close()
      channel.port2.close()
      const { x, y, z } = editor.getCamera()
      const viewError = Math.max(
        Math.abs(x + expectedView.page.x),
        Math.abs(y + expectedView.page.y),
        Math.abs(z - expectedView.zoom),
      )
      const video = stage.querySelector('.picture video')
      const matrix = video ? new DOMMatrix(getComputedStyle(video).transform) : null
      const backgroundError =
        matrix &&
        Math.max(
          Math.abs(matrix.e + expectedView.pointerCrop.x * size.w * expectedView.zoom),
          Math.abs(matrix.f + expectedView.pointerCrop.y * size.h * expectedView.zoom),
          Math.abs(matrix.a - expectedView.zoom),
        )
      return { ...trace, elapsedMs, viewError, backgroundError }
    })
    assert.ok(result.viewError < 0.001, `Zoom drifted from the input sequence: ${result.viewError}`)
    assert.ok(
      result.backgroundError === null || result.backgroundError < 0.03,
      `Video drifted from the ink: ${result.backgroundError}`,
    )
    results.push({
      ...result,
      elapsedMs: +result.elapsedMs.toFixed(1),
      rendererTaskMs: +(((await taskDuration()) - before) * 1000).toFixed(1),
    })
  }
  await cdp.detach()
  console.log(JSON.stringify({ root, wheelEvents: 120, liveStrokes: 256, results }))
} finally {
  await app?.close()
  await server.close()
}
