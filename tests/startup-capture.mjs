import assert from 'node:assert/strict'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from '../scripts/editor-window.mjs'

const editorGate = Promise.withResolvers()
const port = 18437
const server = await createServer({
  server: { port },
  plugins: [
    {
      name: 'hold-editor-startup',
      configureServer(server) {
        server.middlewares.use('/src/main.tsx', (_request, _response, next) => {
          void editorGate.promise.then(next)
        })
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
  await page.waitForFunction(() => !!window.desktop)
  assert.equal(await page.locator('.tl-canvas').count(), 0)
  await page.evaluate(() => {
    const media = navigator.mediaDevices
    const getDisplayMedia = media.getDisplayMedia.bind(media)
    window.displayRequests = 0
    media.getDisplayMedia = (options) => {
      window.displayRequests++
      return getDisplayMedia(options)
    }
  })

  // Test through the native menu so the suite does not claim the user's global shortcut.
  const openPicker = () =>
    app.evaluate(({ Menu }) => {
      const menu = Menu.getApplicationMenu()
      const canvas = menu.items.find((item) => item.label === 'Canvas').submenu
      canvas.items.find((item) => item.label === 'Capture screen region').click()
    })
  await openPicker()
  const isPicker = (win) => win.url().endsWith('/crop.html')
  const crop =
    app.windows().find(isPicker) ??
    (await app.waitForEvent('window', { predicate: isPicker, timeout: 4000 }))
  await crop.getByText('Drag to send a live crop').waitFor()
  async function dragCrop(start, end) {
    await crop.waitForFunction(() => document.visibilityState === 'visible')
    const size = await crop.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    await crop.mouse.move(size.width * start, size.height * start)
    await crop.mouse.down()
    await crop.mouse.move(size.width * end, size.height * end)
    await crop.mouse.up()
  }
  await dragCrop(0.2, 0.5)
  const pickerHidden = await app.evaluate(async ({ BrowserWindow }) => {
    const picker = BrowserWindow.getAllWindows().find(
      (win) => win.getTitle() === 'Select capture area',
    )
    if (!picker.isVisible()) return true
    return new Promise((resolve) => {
      const onHide = () => {
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        picker.removeListener('hide', onHide)
        resolve(false)
      }, 3000)
      picker.once('hide', onHide)
    })
  })
  assert.ok(pickerHidden, 'Committing a selection during startup hides the native picker')
  const preview = page.locator('.startup-picture video')
  await preview.waitFor({ state: 'visible' })
  await preview.evaluate(async (video) => {
    window.startupVideo = video
    window.firstCropTransform = getComputedStyle(video).transform
    await new Promise((resolve) => video.requestVideoFrameCallback(resolve))
  })
  assert.equal(await page.locator('.tl-canvas').count(), 0)
  assert.equal(await page.evaluate(() => window.displayRequests), 1)
  await openPicker()
  await dragCrop(0.3, 0.7)
  await page.waitForFunction(() => {
    const video = document.querySelector('.startup-picture video')
    return video && getComputedStyle(video).transform !== window.firstCropTransform
  })
  await preview.evaluate((video) => {
    window.startupMatrix = new DOMMatrixReadOnly(getComputedStyle(video).transform)
  })
  assert.equal(await preview.evaluate((video) => video === window.startupVideo), true)
  assert.equal(await page.evaluate(() => window.displayRequests), 1)

  editorGate.resolve()
  await page.locator('.mode-button.live').waitFor({ timeout: 20000 })
  assert.equal(await page.evaluate(() => window.displayRequests), 1)
  const attached = page.locator('.picture video')
  await attached.waitFor({ state: 'visible' })
  const handoff = await attached.evaluate((video) => {
    const next = new DOMMatrixReadOnly(getComputedStyle(video).transform)
    const before = window.startupMatrix
    // Windows display scaling can round the layout box by a fraction of a CSS pixel.
    const x = Math.max(
      Math.abs(next.e - before.e),
      Math.abs(next.a * video.videoWidth + next.e - (before.a * video.videoWidth + before.e)),
    )
    const y = Math.max(
      Math.abs(next.f - before.f),
      Math.abs(next.d * video.videoHeight + next.f - (before.d * video.videoHeight + before.f)),
    )
    return { sameVideo: video === window.startupVideo, cropDifferencePx: Math.max(x, y) }
  })
  assert.ok(handoff.sameVideo)
  assert.ok(handoff.cropDifferencePx < 0.25, JSON.stringify(handoff))
  assert.equal(await preview.count(), 0)
  console.log(
    JSON.stringify({
      pickerDuringStartup: true,
      videoBeforeTools: true,
      reusedStartupStream: true,
      sameCrop: true,
    }),
  )
} finally {
  editorGate.resolve()
  await app?.close()
  await server.close()
}
