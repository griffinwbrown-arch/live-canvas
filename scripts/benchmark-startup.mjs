import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const dependencyCache = path.join(root, 'node_modules', '.vite')
await mkdir(dependencyCache, { recursive: true })
const resolvedCache = await realpath(dependencyCache)
const cache = await mkdtemp(path.join(resolvedCache, 'startup-'))
const port = 18443
const origin = `http://127.0.0.1:${port}`

async function measure(cacheDir) {
  const start = performance.timeOrigin + performance.now()
  const server = await createServer({
    root,
    cacheDir,
    server: { port, strictPort: true },
    plugins: [
      {
        name: 'measure-first-canvas',
        transformIndexHtml: () => [
          {
            tag: 'script',
            injectTo: 'head-prepend',
            children: `
              const observer = new MutationObserver(() => {
                if (!document.querySelector('.tl-canvas') || !document.querySelector('[aria-label="Pen"]')) return
                performance.mark('editor ready')
                observer.disconnect()
              })
              observer.observe(document, { childList: true, subtree: true })`,
          },
        ],
      },
    ],
  })
  let app
  try {
    await server.listen()
    const listening = performance.timeOrigin + performance.now()
    app = await electron.launch({
      cwd: root,
      args: ['.', '--test'],
      env: { ...process.env, LIVE_CANVAS_DEV: origin },
    })
    const page = await findEditorWindow(app)
    await page.waitForFunction(() => performance.getEntriesByName('editor ready').length)
    const result = await page.evaluate(() => {
      const ready = performance.getEntriesByName('editor ready')[0].startTime
      const beforeReady = performance
        .getEntriesByType('resource')
        .filter((item) => item.startTime <= ready)
      const modules = beforeReady.filter((item) => item.initiatorType === 'script')
      return {
        readyAt: performance.timeOrigin + ready,
        navigationMs: ready,
        scriptResponseMs: Math.max(0, ...modules.map((item) => item.responseEnd)),
        scriptRequests: modules.length,
        scriptBytes: modules.reduce((total, item) => total + item.decodedBodySize, 0),
        tldrawAssetModules: modules.filter((item) =>
          decodeURIComponent(item.name).includes('/@tldraw/assets/'),
        ).length,
        failedAssets: beforeReady
          .filter((item) => item.responseStatus >= 400)
          .map((item) => item.name),
      }
    })
    assert.deepEqual(result.failedAssets, [])
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((win) => win.getTitle() === 'Live Canvas')
        .showInactive()
    })
    await page.getByRole('button', { name: 'Pen', exact: true }).click()
    await page.mouse.move(320, 310)
    await page.mouse.down()
    await page.mouse.move(450, 390, { steps: 5 })
    await page.mouse.up()
    await page.locator('.tl-shape').waitFor()

    return {
      totalMs: result.readyAt - start,
      electronAndEditorMs: result.readyAt - listening,
      navigationMs: result.navigationMs,
      scriptResponseMs: result.scriptResponseMs,
      scriptRequests: result.scriptRequests,
      scriptBytes: result.scriptBytes,
      tldrawAssetModules: result.tldrawAssetModules,
    }
  } finally {
    await app?.close()
    await server.close()
  }
}

function report(samples) {
  return {
    medians: Object.fromEntries(
      Object.keys(samples[0]).map((metric) => [
        metric,
        +samples
          .map((sample) => sample[metric])
          .sort((a, b) => a - b)[1]
          .toFixed(1),
      ]),
    ),
    samples,
  }
}
try {
  const cold = []
  const warm = []
  for (let i = 0; i < 3; i++) {
    const cacheDir = path.join(cache, String(i))
    cold.push(await measure(cacheDir))
    warm.push(await measure(cacheDir))
  }
  console.log(JSON.stringify({ root, cold: report(cold), warm: report(warm) }))
} finally {
  if (path.dirname(cache) === resolvedCache) await rm(cache, { recursive: true, force: true })
}
