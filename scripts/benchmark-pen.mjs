import assert from 'node:assert/strict'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
const shapeCount = Number(process.argv[3] || 900)
const profile = process.env.LIVE_CANVAS_PROFILE_PEN === '1'
assert.ok(Number.isInteger(shapeCount) && shapeCount >= 0 && shapeCount <= 3000)
process.chdir(root)
const port = 18450
const server = await createServer({
  root,
  server: { port, strictPort: true },
  plugins: [
    {
      name: 'pen-benchmark-fixture',
      enforce: 'pre',
      transform(code, id) {
        const file = id.replaceAll('\\', '/')
        if (file.endsWith('/src/CanvasChrome.tsx'))
          return code.replace(
            'export function CanvasChrome(p: Props) {',
            'export function CanvasChrome(p: Props) { window.penToolbarRenders = (window.penToolbarRenders || 0) + 1;',
          )
        if (!file.endsWith('/src/main.tsx')) return
        return `import { b64Vecs, createShapeId } from 'tldraw'\n${code.replace(
          'editor.current = ed',
          'editor.current = ed; window.penBenchmark = { editor: ed, b64Vecs, createShapeId }',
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
  await page.waitForFunction(() => window.penBenchmark)
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((win) => win.getTitle() === 'Live Canvas')
    win.setSize(1100, 720)
    win.showInactive()
  })
  await page.evaluate((count) => {
    const { editor, b64Vecs, createShapeId } = window.penBenchmark
    const segment = {
      type: 'free',
      dim: 3,
      path: b64Vecs.encodePoints(
        Array.from({ length: 32 }, (_, i) => ({
          x: i * 2,
          y: Math.sin(i * 0.34) * 8,
          z: 0.5 + 0.25 * Math.sin(i / 8),
        })),
        3,
      ),
    }
    const bounds = editor.getViewportPageBounds()
    const columns = 30
    const rows = Math.ceil(count / columns)
    editor.createShapes(
      Array.from({ length: count }, (_, i) => ({
        id: createShapeId(`pen-history-${i}`),
        type: 'draw',
        x: bounds.x + 40 + (i % columns) * ((bounds.w - 120) / columns),
        y: bounds.y + 40 + Math.floor(i / columns) * ((bounds.h - 100) / rows),
        props: { isComplete: true, isPen: true, segments: [segment] },
      })),
    )
    editor.setCurrentTool('draw')
    const original = editor.updateShapes.bind(editor)
    editor.updateShapes = (shapes) => {
      const start = performance.now()
      const result = original(shapes)
      if (window.penBenchmark.trace) {
        window.penBenchmark.trace.shapeUpdates++
        window.penBenchmark.trace.shapeUpdateMs += performance.now() - start
      }
      return result
    }
  }, shapeCount)

  const cdp = await page.context().newCDPSession(page)
  const tasks = async () =>
    (await cdp.send('Performance.getMetrics')).metrics.find(({ name }) => name === 'TaskDuration')
      .value
  await cdp.send('Performance.enable')
  if (profile) await cdp.send('Profiler.enable')
  const trials = []
  for (let i = 0; i < 6; i++) {
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    )
    const before = await tasks()
    if (profile) await cdp.send('Profiler.start')
    const trial = await page.evaluate(async () => {
      const benchmark = window.penBenchmark
      const { editor, b64Vecs } = benchmark
      const bounds = editor.getViewportScreenBounds()
      const before = new Set(editor.getCurrentPageShapeIds())
      const trace = (benchmark.trace = { shapeUpdates: 0, shapeUpdateMs: 0 })
      const toolbarStart = window.penToolbarRenders || 0
      const frames = []
      const point = (step) => ({
        // Traverse the viewport twice so successive samples exceed tldraw's 1px merge radius.
        x: bounds.x + bounds.w * (0.15 + 0.7 * (1 - Math.abs(1 - step / 160))),
        y: bounds.y + bounds.h * (0.5 + 0.18 * Math.sin(step / 80)),
        z: 0.52 + 0.26 * Math.sin(step / 16),
      })
      const send = (name, step) =>
        editor.dispatch({
          type: 'pointer',
          target: 'canvas',
          name,
          point: point(step),
          pointerId: 1,
          button: 0,
          isPen: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          metaKey: false,
          accelKey: false,
        })
      let last = performance.now()
      send('pointer_down', 0)
      for (let step = 1; step <= 320;) {
        for (let n = 0; n < 8; n++) send('pointer_move', step++)
        const time = await new Promise(requestAnimationFrame)
        frames.push(time - last)
        last = time
      }
      send('pointer_up', 320)
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const created = editor.getCurrentPageShapes().filter(({ id }) => !before.has(id))
      editor.deleteShapes(created.map(({ id }) => id))
      const props = created[0]?.props
      benchmark.trace = null
      const samples = props?.segments.flatMap(({ path, dim }) => b64Vecs.decodePoints(path, dim))
      return {
        ...trace,
        viewport: [bounds.w, bounds.h, editor.getZoomLevel()],
        toolbarRenders: (window.penToolbarRenders || 0) - toolbarStart,
        longestFrameMs: Math.max(...frames),
        slowFrames: frames.filter((value) => value > 24).length,
        created: created.length,
        closed: props?.isComplete ?? false,
        pen: props?.isPen ?? false,
        points: samples?.length ?? 0,
        wrongPressures: samples?.filter(({ z }, step) => {
          const expected = +(point(step).z * 1.25).toFixed(2)
          return Math.abs(z - expected) > 0.011
        }).length,
      }
    })
    trial.rendererTaskMs = +(((await tasks()) - before) * 1000).toFixed(1)
    assert.deepEqual(
      [trial.created, trial.closed, trial.pen, trial.points, trial.wrongPressures],
      [1, true, true, 321, 0],
      JSON.stringify(trial),
    )
    trials.push(trial)
    if (profile) {
      const { profile: result } = await cdp.send('Profiler.stop')
      const counts = new Map()
      const frames = new Map(result.nodes.map(({ id, callFrame }) => [id, callFrame]))
      for (const id of result.samples) {
        const frame = frames.get(id)
        if (frame?.url) {
          const label = `${frame.functionName || '(anonymous)'} (${frame.url.split('/').at(-1)}:${frame.lineNumber + 1})`
          counts.set(label, (counts.get(label) || 0) + 1)
        }
      }
      trial.hot = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14)
    }
  }
  await cdp.detach()
  const renderChecks = await page.evaluate(async () => {
    const { editor, createShapeId } = window.penBenchmark
    editor.setCurrentTool('select')
    const [first, second, group] = ['first', 'second', 'group'].map((name) =>
      createShapeId(`pen-check-${name}`),
    )
    const nextRender = () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const node = (id) => document.querySelector(`[data-shape-id="${id}"]`)
    const viewport = editor.getViewportPageBounds()
    editor.createShapes(
      [first, second].map((id) => ({
        id,
        type: 'geo',
        x: viewport.x + viewport.w / 2,
        y: viewport.y + viewport.h / 2,
      })),
    )
    await nextRender()
    const originalFirst = node(first)
    const originalSecond = node(second)
    const isFirstBehind = () => Number(node(first).style.zIndex) < Number(node(second).style.zIndex)
    const initialOrder = isFirstBehind()
    editor.sendToBack([second])
    await nextRender()
    const orderUpdated = !isFirstBehind()
    editor.groupShapes([first, second], { groupId: group, select: false })
    if (editor.getShape(first).parentId !== group || editor.getShape(second).parentId !== group)
      throw new Error('The test shapes were not grouped')
    await nextRender()
    editor.markHistoryStoppingPoint('test inherited opacity')
    editor.updateShape({ id: group, type: 'group', opacity: 0.4 })
    await nextRender()
    const opacityUpdated = [first, second].every((id) => Number(node(id).style.opacity) === 0.4)
    editor.undo()
    await nextRender()
    const opacityRestored = [first, second].every((id) => Number(node(id).style.opacity) === 1)
    return {
      initialOrder,
      orderUpdated,
      opacityUpdated,
      opacityRestored,
      reusedNodes: originalFirst === node(first) && originalSecond === node(second),
    }
  })
  assert.deepEqual(renderChecks, {
    initialOrder: true,
    orderUpdated: true,
    opacityUpdated: true,
    opacityRestored: true,
    reusedNodes: true,
  })
  const [warmup, ...measured] = trials
  const medianTask = measured.map(({ rendererTaskMs }) => rendererTaskMs).sort((a, b) => a - b)[2]
  console.log(JSON.stringify({ root, shapeCount, medianTask, measured, warmup, renderChecks }))
} finally {
  await app?.close()
  await server.close()
}
