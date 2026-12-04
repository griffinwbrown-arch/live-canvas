import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const port = 18440
let checksFiltering = false
const server = await createServer({
  root,
  server: { port },
  plugins: [
    {
      name: 'ink-benchmark-fixture',
      enforce: 'pre',
      transform(code, id) {
        if (!id.replaceAll('\\', '/').endsWith('/src/main.tsx')) return
        assert.ok(code.includes('editor.current = ed'))
        const filteredIds = 'const ids = getInkExportIds(ed, bounds)'
        checksFiltering = code.includes(filteredIds)
        return (
          "import { b64Vecs, createShapeId, toRichText } from 'tldraw'\n" +
          code
            .replace(
              'editor.current = ed',
              'editor.current = ed; Object.assign(window, { benchmarkEditor: ed, b64Vecs, createShapeId, toRichText })',
            )
            .replace(
              filteredIds,
              'const ids = window.benchmarkAllInk ? [...ed.getCurrentPageShapeIds()] : getInkExportIds(ed, bounds)',
            )
        )
      },
    },
  ],
})
const resultDir = path.join(root, 'test-results')
await fs.mkdir(resultDir, { recursive: true })
const runDir = await fs.mkdtemp(path.join(resultDir, 'dense-ink-'))
const resultPath = path.join(runDir, 'snip.png')
await server.listen()
let app

try {
  app = await electron.launch({
    args: ['.', '--test'],
    env: { ...process.env, LIVE_CANVAS_DEV: `http://127.0.0.1:${port}` },
  })
  const page = await findEditorWindow(app)
  await page.waitForFunction(() => window.benchmarkEditor)
  await app.evaluate(({ BrowserWindow, dialog }, filePath) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.getTitle() === 'Live Canvas')
      .showInactive()
    globalThis.benchmarkSavePath = filePath
    dialog.showSaveDialog = async () => ({
      canceled: false,
      filePath: globalThis.benchmarkSavePath,
    })
  }, resultPath)
  const count = 3600
  const fixture = await page.evaluate((count) => {
    const { benchmarkEditor: ed, b64Vecs, createShapeId, toRichText } = window
    const viewport = ed.getViewportScreenBounds()
    const point = (fraction) => ({
      x: viewport.x + viewport.w * fraction,
      y: viewport.y + viewport.h * fraction,
    })
    const start = point(0.44)
    const end = point(0.56)
    const topLeft = ed.screenToPage(start)
    const center = ed.screenToPage(viewport.center)
    const points = Array.from({ length: 64 }, (_, i) => ({
      x: i * 2,
      y: 4 * Math.sin(i * 0.17),
      z: 0.5 + 0.25 * Math.sin(i * 0.1),
    }))
    const segment = { type: 'free', path: b64Vecs.encodePoints(points, 3), dim: 3 }
    const stroke = (id, x, y, props = {}) => ({
      id: createShapeId(id),
      type: 'draw',
      x,
      y,
      props: { segments: [segment], isComplete: true, isPen: true, ...props },
    })
    const markers = [
      stroke('crossing', center.x - 65, center.y, { size: 'xl', color: 'blue' }),
      stroke('edge', topLeft.x - 22, topLeft.y - 2, { size: 'xl', color: 'red' }),
      {
        ...stroke('rotated', center.x + 42, center.y - 33, { color: 'green' }),
        rotation: Math.PI / 3,
      },
      {
        ...stroke('highlight', center.x - 65, center.y + 30, { size: 'xl', color: 'yellow' }),
        type: 'highlight',
      },
      {
        id: createShapeId('label'),
        type: 'text',
        x: center.x - 24,
        y: center.y - 50,
        props: { richText: toRichText('Ink') },
      },
      {
        id: createShapeId('frame'),
        type: 'frame',
        x: center.x + 42,
        y: center.y + 16,
        props: { name: 'Frame', w: 42, h: 40 },
      },
      {
        ...stroke('clipped-ink', -20, 12, { color: 'violet' }),
        parentId: createShapeId('frame'),
      },
    ]
    ed.createShapes([
      ...Array.from({ length: count }, (_, i) =>
        stroke(`distant-${i}`, 2200 + (i % 60) * 150, 1300 + Math.floor(i / 60) * 20),
      ),
      ...markers,
    ])
    const totalShapes = ed.getCurrentPageShapeIds().size
    if (totalShapes !== count + markers.length) throw Error(`Unexpected shape count ${totalShapes}`)
    const svgExports = []
    const toImage = ed.toImage.bind(ed)
    ed.toImage = async (shapes, ...args) => {
      const before = performance.now()
      try {
        return await toImage(shapes, ...args)
      } finally {
        svgExports.push({ shapes: shapes.length, elapsed: performance.now() - before })
      }
    }
    const stats = { durations: [], svgExports, started: 0 }
    window.snipBenchmark = stats
    document.addEventListener(
      'pointerup',
      (event) => {
        if (event.target.closest('.selection-layer')) stats.started = performance.now()
      },
      true,
    )
    const status = document.querySelector('[role="status"]')
    let saved = false
    new MutationObserver(() => {
      const next = status.textContent.startsWith('Saved snip.png')
      if (next && !saved) stats.durations.push(performance.now() - stats.started)
      saved = next
    }).observe(status, { childList: true, characterData: true, subtree: true })
    return { start, end, count: totalShapes }
  }, count)

  const bar = page.getByRole('toolbar', { name: 'Canvas toolbar' })
  let saves = 0
  const saveSnip = async () => {
    await bar.getByRole('button', { name: 'Save options' }).click()
    await page.getByRole('button', { name: 'Save snip' }).click()
    await page.mouse.move(fixture.start.x, fixture.start.y)
    await page.mouse.down()
    await page.mouse.move(fixture.end.x, fixture.end.y)
    await page.mouse.up()
    await page.waitForFunction(
      (samples) => window.snipBenchmark.durations.length === samples,
      ++saves,
    )
  }
  async function setDestination(folder, includeAllInk = false) {
    const destinationDir = path.join(runDir, folder)
    await fs.mkdir(destinationDir)
    const target = path.join(destinationDir, 'snip.png')
    await app.evaluate((_, filePath) => {
      globalThis.benchmarkSavePath = filePath
    }, target)
    await page.evaluate((allInk) => (window.benchmarkAllInk = allInk), includeAllInk)
    return target
  }
  const inspectSnip = (file, referencePath = null) =>
    app.evaluate(
      ({ nativeImage }, { file, referencePath }) => {
        const image = nativeImage.createFromPath(file)
        const bitmap = image.getBitmap()
        let colored = 0
        let inked = 0
        for (let i = 0; i < bitmap.length; i += 4) {
          const [blue, green, red] = bitmap.subarray(i, i + 3)
          if (blue !== green || green !== red) colored++
          if (blue !== 255 || green !== 255 || red !== 255) inked++
        }
        const { width, height } = image.getSize()
        const reference = referencePath ? nativeImage.createFromPath(referencePath) : null
        return {
          width,
          height,
          colored,
          inked,
          matchesReference:
            reference &&
            reference.getSize().width === width &&
            reference.getSize().height === height &&
            bitmap.equals(reference.getBitmap()),
        }
      },
      { file, referencePath },
    )
  async function compareWithAllInk(file, folder) {
    const reference = await setDestination(folder, true)
    await saveSnip()
    const result = await inspectSnip(file, reference)
    assert.ok(result.matchesReference, `Pixels changed in ${folder}`)
    return result
  }
  for (let i = 0; i < 4; i++) await saveSnip()
  const stats = await page.evaluate(() => window.snipBenchmark)
  const result = checksFiltering
    ? await compareWithAllInk(resultPath, 'unfiltered')
    : await inspectSnip(resultPath)
  assert.ok(result.width > 10 && result.height > 10 && result.colored > 50)

  if (checksFiltering) {
    assert.ok(stats.svgExports.every(({ shapes }) => shapes === fixture.count - count))
    await page.evaluate(() => {
      const ed = window.benchmarkEditor
      ed.deleteShapes(
        ed
          .getCurrentPageShapes()
          .filter((shape) => shape.type !== 'frame' && !shape.id.startsWith('shape:distant-')),
      )
    })
    const framePath = await setDestination('frame')
    await saveSnip()
    assert.equal(await page.evaluate(() => window.snipBenchmark.svgExports.at(-1).shapes), 2)
    const frame = await compareWithAllInk(framePath, 'frame-unfiltered')
    assert.ok(frame.inked > 0)
  }
  const sampleCount = saves
  const svgCount = await page.evaluate(() => window.snipBenchmark.svgExports.length)
  await page.evaluate(() => {
    const ed = window.benchmarkEditor
    ed.deleteShapes(
      ed.getCurrentPageShapes().filter((shape) => !shape.id.startsWith('shape:distant-')),
    )
  })
  const emptyPath = await setDestination('empty')
  for (let i = 0; i < 4; i++) await saveSnip()
  const empty = await inspectSnip(emptyPath)
  assert.equal(empty.inked, 0)
  const emptyStats = await page.evaluate(() => window.snipBenchmark)
  assert.equal(emptyStats.svgExports.length - svgCount, checksFiltering ? 0 : 4)
  const median = (values) =>
    +values
      .slice(1)
      .sort((a, b) => a - b)[1]
      .toFixed(1)
  console.log(
    JSON.stringify({
      root,
      totalShapes: fixture.count,
      firstSaveMs: +stats.durations[0].toFixed(1),
      savedMs: median(stats.durations),
      inkExportMs: median(stats.svgExports.map((sample) => sample.elapsed)),
      shapesSentToExporter: stats.svgExports.map((sample) => sample.shapes),
      emptySnipMs: median(emptyStats.durations.slice(sampleCount)),
      result,
      resultPath,
    }),
  )
} finally {
  await app?.close()
  await server.close()
}
