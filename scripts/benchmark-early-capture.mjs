import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const cacheRoot = path.join(root, 'node_modules', '.vite')
await mkdir(cacheRoot, { recursive: true })
const resolvedCacheRoot = await realpath(cacheRoot)
const cache = await mkdtemp(path.join(resolvedCacheRoot, 'early-capture-'))
const port = 18452
const serverFor = (run) =>
  createServer({
    root,
    cacheDir: path.join(cache, String(run)),
    server: { port, strictPort: true },
    plugins: [
      {
        name: 'measure-early-capture',
        transformIndexHtml: () => [
          {
            tag: 'script',
            injectTo: 'head-prepend',
            children: `
        const time = () => performance.timeOrigin + performance.now()
        window.startupTiming = {}
        const check = new MutationObserver(() => {
          const ready = document.querySelector('.tl-canvas') && document.querySelector('[aria-label="Pen"]')
          if (ready && !window.startupTiming.tools) window.startupTiming.tools = time()
          const video = document.querySelector('.picture:not([hidden]) video')
          if (video && video.videoWidth && !window.startupTiming.videoAttached) {
            window.startupTiming.videoAttached = time()
            video.requestVideoFrameCallback(() => { window.startupTiming.frame = time() })
          }
        })
        check.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] })
      `,
          },
        ],
      },
    ],
  })
try {
  const rows = []
  for (let i = 0; i < 6; i++) {
    const server = await serverFor(i)
    let app
    try {
      await server.listen()
      app = await electron.launch({
        cwd: root,
        args: ['.', '--test'],
        env: { ...process.env, LIVE_CANVAS_DEV: `http://127.0.0.1:${port}` },
      })
      const selection = await app.evaluate(async ({ BrowserWindow, Menu }) => {
        const deadline = performance.now() + 4000
        let opened = false
        while (performance.now() < deadline) {
          if (!opened) {
            const canvas = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Canvas')
            const capture = canvas?.submenu?.items.find(
              (item) => item.label === 'Capture screen region',
            )
            if (capture) {
              opened = true
              capture.click()
            }
          } else {
            const picker = BrowserWindow.getAllWindows().find((win) =>
              win.webContents.getURL().endsWith('/crop.html'),
            )
            if (picker?.isVisible()) {
              return picker.webContents.executeJavaScript(`
                const at = performance.timeOrigin + performance.now()
                window.crop.commit({x:0.2,y:0.2,w:0.4,h:0.4})
                at
              `)
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        throw new Error('The native capture picker did not load')
      })
      const page = await findEditorWindow(app)
      await page.waitForFunction(
        () => window.startupTiming?.tools && window.startupTiming?.frame,
        null,
        { timeout: 10000 },
      )
      const { tools, frame, videoAttached, started } = await page.evaluate(() => ({
        ...window.startupTiming,
        started: performance.timeOrigin,
      }))
      const ms = (n) => Math.round(n * 10) / 10
      const row = {
        frameAfterNavigationMs: ms(frame - started),
        firstVisibleFrameMs: ms(frame - selection),
        videoAttachedMs: ms(videoAttached - selection),
        drawingToolsMs: ms(tools - selection),
        selectedAfterNavMs: ms(selection - started),
        videoBeforeTools: frame < tools,
      }
      assert.ok(row.firstVisibleFrameMs > 0)
      rows.push(row)
    } finally {
      await app?.close()
      await server.close()
    }
  }
  const measured = rows.slice(1)
  const median = (key) => measured.map((row) => row[key]).sort((a, b) => a - b)[2]
  console.log(
    JSON.stringify({
      root,
      first: rows[0],
      median: {
        frameAfterNavigationMs: median('frameAfterNavigationMs'),
        firstVisibleFrameMs: median('firstVisibleFrameMs'),
        videoAttachedMs: median('videoAttachedMs'),
        drawingToolsMs: median('drawingToolsMs'),
      },
      measured,
    }),
  )
} finally {
  if (path.dirname(cache) === resolvedCacheRoot) await rm(cache, { recursive: true, force: true })
}
