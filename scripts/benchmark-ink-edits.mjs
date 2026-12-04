import assert from 'node:assert/strict'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
const shapeCount = Number(process.argv[3] || 780)
assert.ok(Number.isInteger(shapeCount) && shapeCount >= 100 && shapeCount <= 2400)
process.chdir(root)
const port = 18448
let incremental = false
const server = await createServer({
  root,
  server: { port, strictPort: true },
  plugins: [
    {
      name: 'ink-edit-benchmark-fixture',
      enforce: 'pre',
      transform(code, id) {
        const file = id.replaceAll('\\', '/')
        if (file.endsWith('/src/inkExport.ts')) {
          incremental = code.includes('updateFreehandSvg(')
          return code.replace(
            'const cached = previousInk.get(editor)',
            'const cached = window.benchmarkFullInk ? undefined : previousInk.get(editor)',
          )
        }
        if (!file.endsWith('/src/main.tsx')) return
        return `import { b64Vecs, createShapeId } from 'tldraw'\n${code
          .replace(
            'cached?.picture === picture',
            '!window.benchmarkFullInk && cached?.picture === picture',
          )
          .replace(
            'editor.current = ed',
            "editor.current = ed; Object.assign(window, { inkEditFixture: { editor: ed, b64Vecs, createShapeId, exportPng: () => exportImage('copy') } })",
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
  await page.waitForFunction(() => window.inkEditFixture)
  await app.evaluate(({ BrowserWindow, clipboard }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.getTitle() === 'Live Canvas')
      .showInactive()
    clipboard.writeImage = (image) => {
      globalThis.inkEditImage = image
    }
    clipboard.write = async ([item]) => {
      globalThis.inkEditImage = Buffer.from(await (await item.getType('image/png')).arrayBuffer())
    }
  })
  const setup = await page.evaluate((shapeCount) => {
    const { editor, b64Vecs, createShapeId } = window.inkEditFixture
    const bounds = editor.getViewportPageBounds()
    const segment = {
      type: 'free',
      dim: 3,
      path: b64Vecs.encodePoints(
        Array.from({ length: 84 }, (_, i) => ({
          x: i * 0.77,
          y: Math.sin(i * 0.18) * 6,
          z: 0.5 + Math.cos(i * 0.08) * 0.2,
        })),
        3,
      ),
    }
    const stroke = (id, x, y, color = 'black', type = 'draw') => ({
      id: createShapeId(id),
      type,
      x,
      y,
      props: { segments: [segment], isComplete: true, isPen: true, color },
    })
    const columns = Math.max(30, Math.round(Math.sqrt(shapeCount * 1.2)))
    const rows = Math.ceil(shapeCount / columns)
    const denseInk = Array.from({ length: shapeCount }, (_, i) =>
      stroke(
        `existing-${i}`,
        bounds.x + 80 + (i % columns) * ((bounds.w - 160) / columns),
        bounds.y + 65 + Math.floor(i / columns) * ((bounds.h - 130) / rows),
        ['black', 'red', 'blue'][i % 3],
        i % 10 === 0 ? 'highlight' : 'draw',
      ),
    )
    editor.createShapes(denseInk)
    window.makeEditedStroke = (i) =>
      stroke(
        `edited-${i}`,
        bounds.center.x + i * 9 - 20,
        bounds.center.y + i * 9 - 25,
        i % 2 === 0 ? 'green' : 'violet',
        i % 2 === 0 ? 'draw' : 'highlight',
      )
    const toImage = editor.toImage.bind(editor)
    const renders = (window.inkEditRenders = [])
    editor.toImage = async (ids, options) => {
      const start = performance.now()
      const result = await toImage(ids, options)
      renders.push({
        count: ids.length,
        elapsedMs: performance.now() - start,
      })
      return result
    }
    return { shapeCount: editor.getCurrentPageShapeIds().size }
  }, shapeCount)
  assert.equal(setup.shapeCount, shapeCount)

  async function copy(full = false) {
    await app.evaluate(() => {
      globalThis.inkEditImage = undefined
    })
    const result = await page.evaluate(async (full) => {
      window.benchmarkFullInk = full
      const renders = window.inkEditRenders
      const start = performance.now()
      const offset = renders.length
      await window.inkEditFixture.exportPng()
      return {
        elapsedMs: performance.now() - start,
        renders: renders.slice(offset),
      }
    }, full)
    assert.ok(await app.evaluate(() => !!globalThis.inkEditImage), 'Copy must write a PNG')
    return result
  }
  async function compareWithFullRender(label) {
    await app.evaluate(() => {
      globalThis.inkEditReference = globalThis.inkEditImage
    })
    await copy(true)
    const comparison = await app.evaluate(({ nativeImage }) => {
      const decode = (image) =>
        Buffer.isBuffer(image) ? nativeImage.createFromBuffer(image) : image
      const actual = decode(globalThis.inkEditReference)
      const expected = decode(globalThis.inkEditImage)
      const a = actual.getBitmap()
      const b = expected.getBitmap()
      const { width, height } = actual.getSize()
      const sameSize = width === expected.getSize().width && height === expected.getSize().height
      return { sameSize, width, height, samePixels: a.equals(b) }
    })
    assert.ok(
      comparison.sameSize && comparison.samePixels,
      `${label}: ${JSON.stringify(comparison)}`,
    )
  }
  const first = await copy()
  const edits = []
  for (let i = 0; i < 8; i++) {
    await page.evaluate((i) => {
      const { editor, createShapeId } = window.inkEditFixture
      const stroke = window.makeEditedStroke(Math.floor(i / 4))
      if (i % 4 === 0) editor.createShape(stroke)
      if (i % 4 === 1)
        editor.updateShape({ id: stroke.id, type: stroke.type, props: { color: 'red' } })
      if (i % 4 === 2) editor.updateShape({ id: stroke.id, type: stroke.type, x: stroke.x + 115 })
      if (i % 4 === 3) editor.deleteShape(createShapeId(`edited-${Math.floor(i / 4)}`))
    }, i)
    edits.push(await copy())
  }
  assert.equal(first.renders[0].count, shapeCount)
  if (incremental) {
    assert.deepEqual(
      edits.map(({ renders }) => renders.map(({ count }) => count)),
      [[1], [1], [1], [], [1], [1], [1], []],
    )
  }
  for (const edit of [
    'append',
    'recolor',
    'move',
    'delete',
    'undo',
    'rotate',
    'pair',
    'external',
    'mixed',
  ]) {
    await page.evaluate((edit) => {
      const { editor } = window.inkEditFixture
      const stroke = window.makeEditedStroke(10)
      if (edit === 'append') editor.createShape(stroke)
      if (edit === 'recolor')
        editor.updateShape({ id: stroke.id, type: stroke.type, props: { color: 'blue' } })
      if (edit === 'move')
        editor.updateShape({ id: stroke.id, type: stroke.type, x: stroke.x - 85 })
      if (edit === 'delete') {
        editor.markHistoryStoppingPoint('delete stroke')
        editor.deleteShape(stroke.id)
      }
      if (edit === 'undo') editor.undo()
      if (edit === 'rotate') editor.updateShape({ id: stroke.id, type: stroke.type, rotation: 1 })
      if (edit === 'pair') {
        editor.createShape(window.makeEditedStroke(12))
        editor.updateShape({ id: stroke.id, type: stroke.type, opacity: 0.32 })
      }
      if (edit === 'external')
        editor.createShape({ ...window.makeEditedStroke(11), x: 8000, y: 4000 })
      if (edit === 'mixed')
        editor.createShape({ type: 'geo', x: stroke.x, y: stroke.y, props: { geo: 'rectangle' } })
    }, edit)
    const rendered = await copy()
    if (incremental && edit === 'external') assert.deepEqual(rendered.renders, [])
    if (incremental && edit === 'mixed') assert.ok(rendered.renders[0].count > shapeCount)
    await compareWithFullRender(edit)
  }
  const durations = edits.map((run) => run.elapsedMs).sort((a, b) => a - b)
  const mid = durations.length / 2
  console.log(
    JSON.stringify({
      root,
      ...setup,
      first,
      medianMs: +((durations[mid - 1] + durations[mid]) / 2).toFixed(1),
      edits,
      identicalReferencePixels: true,
    }),
  )
} finally {
  await app?.close()
  await server.close()
}
