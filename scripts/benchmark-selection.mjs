import assert from 'node:assert/strict'
import path from 'node:path'
import { _electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const port = 18451
const server = await createServer({
  root,
  server: { port, strictPort: true },
  plugins: [
    {
      name: 'measure-selection',
      enforce: 'pre',
      transform(code, id) {
        if (!id.replaceAll('\\', '/').endsWith('/src/main.tsx')) return
        assert.ok(code.includes('function App() {'))
        return code.replace(
          'function App() {',
          'function App() { window.appRenders = (window.appRenders || 0) + 1;',
        )
      },
    },
  ],
})
await server.listen()
let app
try {
  app = await _electron.launch({
    args: ['.', '--test'],
    env: { ...process.env, LIVE_CANVAS_DEV: `http://127.0.0.1:${port}` },
  })
  const page = await findEditorWindow(app)
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((item) => item.getTitle() === 'Live Canvas')
    win.setSize(1100, 720)
    win.showInactive()
  })
  const cdp = await page.context().newCDPSession(page)
  const tasks = async () =>
    (await cdp.send('Performance.getMetrics')).metrics.find(({ name }) => name === 'TaskDuration')
      .value
  await cdp.send('Performance.enable')
  const trials = []
  for (let i = 0; i < 6; i++) {
    await page.getByRole('button', { name: 'Save options' }).click()
    await page.getByRole('button', { name: 'Save snip' }).click()
    const layer = page.locator('.selection-layer')
    const box = await layer.boundingBox()
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.2)
    await page.mouse.down()
    const before = await tasks()
    const result = await layer.evaluate(async (node) => {
      const bounds = node.getBoundingClientRect()
      const renders = window.appRenders
      const channel = new MessageChannel()
      let resolveNext
      channel.port1.onmessage = () => resolveNext()
      const nextTask = () =>
        new Promise((resolve) => {
          resolveNext = resolve
          channel.port2.postMessage(0)
        })
      const waitFrame = () => new Promise(requestAnimationFrame)
      const samples = 320
      for (let step = 1; step <= samples; step++) {
        node.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            pointerType: 'mouse',
            pointerId: 1,
            buttons: 1,
            clientX: bounds.left + bounds.width * (0.2 + (0.5 * step) / samples),
            clientY: bounds.top + bounds.height * (0.2 + (0.4 * step) / samples),
          }),
        )
        await nextTask()
        if (step % 8 === 0) await waitFrame()
      }
      await waitFrame()
      await waitFrame()
      channel.port1.close()
      channel.port2.close()
      const rect = node.querySelector('.selection-rect').getBoundingClientRect()
      const expected = [
        bounds.left + 0.2 * bounds.width,
        bounds.top + 0.2 * bounds.height,
        0.5 * bounds.width,
        0.4 * bounds.height,
      ]
      const coords = [rect.left, rect.top, rect.width, rect.height]
      return {
        appRenders: window.appRenders - renders,
        errors: coords.map((n, i) => Math.abs(n - expected[i])),
      }
    })
    result.rendererTaskMs = Number((((await tasks()) - before) * 1000).toFixed(1))
    assert.ok(
      result.errors.every((n) => n <= 1),
      JSON.stringify(result),
    )
    await page.keyboard.press('Escape')
    await layer.waitFor({ state: 'detached' })
    await page.mouse.up()
    trials.push(result)
  }
  const [warmup, ...measured] = trials
  const median = (key) => measured.map((trial) => trial[key]).sort((a, b) => a - b)[2]
  console.log(
    JSON.stringify({
      root,
      medianAppRenders: median('appRenders'),
      medianTaskMs: median('rendererTaskMs'),
      measured,
      warmup,
    }),
  )
} finally {
  await app?.close()
  await server.close()
}
