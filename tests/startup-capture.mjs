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
  await app.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu()
    const canvas = menu.items.find((item) => item.label === 'Canvas').submenu
    canvas.items.find((item) => item.label === 'Capture screen region').click()
  })
  const isPicker = (win) => win.url().endsWith('/crop.html')
  const crop =
    app.windows().find(isPicker) ??
    (await app.waitForEvent('window', { predicate: isPicker, timeout: 4000 }))
  await crop.getByText('Drag to send a live crop').waitFor()
  await crop.waitForFunction(() => document.visibilityState === 'visible')
  const size = await crop.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  await crop.mouse.move(size.width * 0.2, size.height * 0.2)
  await crop.mouse.down()
  await crop.mouse.move(size.width * 0.5, size.height * 0.5)
  await crop.mouse.up()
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
  assert.equal(await page.evaluate(() => window.displayRequests), 0)

  editorGate.resolve()
  await page.locator('.mode-button.live').waitFor({ timeout: 20000 })
  assert.equal(await page.evaluate(() => window.displayRequests), 1)
  console.log(JSON.stringify({ pickerDuringStartup: true, regionStartedWhenEditorReady: true }))
} finally {
  editorGate.resolve()
  await app?.close()
  await server.close()
}
