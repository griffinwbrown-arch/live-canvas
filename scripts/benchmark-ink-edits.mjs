import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
const shapeCount = Number(process.argv[3] || 780)
const pointCount = Number(process.argv[4] || 84)
const profile = process.env.LIVE_CANVAS_PROFILE_INK_EDITS === '1'
const distinctPressure = process.env.LIVE_CANVAS_DISTINCT_PRESSURE === '1'
const prepare = process.env.LIVE_CANVAS_PREPARE_INK_EDITS === '1'
const mainSource = readFileSync(path.join(root, 'electron/main.cjs'), 'utf8')
const clipboardHistorySize = Number(/const maxClipboardPngs = (\d+)/.exec(mainSource)?.[1] ?? 1)
const canPrepareClipboard = mainSource.includes("handle('prepare-copy-image'")
assert.ok(Number.isInteger(shapeCount) && shapeCount >= 100 && shapeCount <= 2400)
assert.ok(Number.isInteger(pointCount) && pointCount >= 25 && pointCount <= 600)
process.chdir(root)
const port = 18448
let freehandLimit = 0
let canReuseOffscreenPng = false
let canReuseClipboardImage = false
let canRecallPng = false
let svgMethod = 'toImage'
function timeStages(code, stages) {
  if (!profile) return code
  for (const [name, statement] of Object.entries(stages)) {
    assert.ok(code.includes(statement), `Missing ${name} timing point`)
    code = code.replace(
      statement,
      `const ${name}Start = performance.now()\n${statement}\nwindow.inkEditPhases?.push(['${name}', performance.now() - ${name}Start])`,
    )
  }
  return code
}
const server = await createServer({
  root,
  server: { port, strictPort: true },
  plugins: [
    {
      name: 'ink-edit-benchmark-fixture',
      enforce: 'pre',
      transform(code, id) {
        const file = id.replaceAll('\\', '/')
        if (profile && file.endsWith('/src/freehandSvg.ts')) {
          const reader = /export ((?:async )?function readFreehandSvg\(([^)]+)\))/.exec(code)
          if (!reader) return
          const [statement, signature, params] = reader
          const args = params.startsWith('text:') ? 'text, shapes, copyGroups' : 'blob, shapes'
          const wait = signature.startsWith('async') ? 'await ' : ''
          return `${code.replace(statement, signature.replace('readFreehandSvg', 'readStrokeGroups'))}
          export ${signature} {
            const start = performance.now()
            const result = ${wait}readStrokeGroups(${args})
            window.inkEditPhases?.push(['readStrokeGroups', performance.now() - start])
            return result
          }`
        }
        if (file.endsWith('/src/inkExport.ts')) {
          if (code.includes('editor.getSvgString(')) svgMethod = 'getSvgString'
          const match = /const svgLimit = freehand \? ([\d_]+)/.exec(code)
          freehandLimit = Number(match?.[1]?.replaceAll('_', '')) || 0
          const image = code
            .split('\n')
            .find((line) => line.includes('const image =') && line.includes('await loadSvg('))
          return timeStages(code, image ? { raster: image } : {})
            .replace(
              'const cached = previousInk.get(editor)',
              'const cached = window.benchmarkFullInk ? undefined : previousInk.get(editor)',
            )
            .replace(
              '!!visibleInk && blob.size',
              '!window.benchmarkFullInk && !!visibleInk && blob.size',
            )
        }
        if (!file.endsWith('/src/main.tsx')) return
        const preparation = 'const pending = { snapshot, claimed: false, result }'
        if (prepare) assert.ok(code.includes(preparation), 'Missing background PNG preparation')
        canReuseOffscreenPng = code.includes('cached.overlay === overlay')
        canReuseClipboardImage = code.includes('await desktop.copy(revision)')
        canRecallPng = code.includes('const recent = recentPngs.current')
        const overlay = code
          .split('\n')
          .find(
            (line) =>
              line.includes('const overlay = await ') &&
              / (renderExportInk|inkForView)\(/.test(line),
          )
        const composeAndEncode = 'const blob = await encodePng(await composite(rect))'
        return `import { b64Vecs, createShapeId } from 'tldraw'\n${timeStages(code, {
          ...(code.includes(composeAndEncode) ? { composeAndEncode } : {}),
          ...(overlay ? { overlay } : {}),
        })
          .replace(
            'if (!ready || !ed) return',
            'if (!ready || !ed || !window.benchmarkPrepareInk) return',
          )
          .replace(
            'pending.claimed = true',
            'pending.claimed = true; window.sharedPreparation = true',
          )
          .replace(
            preparation,
            `${preparation}
            const started = performance.now()
            const run = { started }
            window.inkPreparations.push(run)
            result.then(
              () => { run.ready = performance.now() },
              () => { run.canceled = true },
            )`,
          )
          .replace(
            'const cached = stillPng.current',
            'const cached = window.benchmarkFullInk ? undefined : stillPng.current',
          )
          .replace(
            'const recent = recentPngs.current',
            'const recent = window.benchmarkFullInk ? [] : recentPngs.current',
          )
          .replaceAll('await desktop.copy(', 'await window.benchmarkCopy(desktop.copy, ')
          .replace(
            'desktop.copy, await blob.arrayBuffer()',
            'desktop.copy, await window.benchmarkCopyBuffer(blob)',
          )
          .replace(
            'isCurrent() ? prepareCopy(data)',
            'isCurrent() ? window.benchmarkPrepareCopy(prepareCopy, data)',
          )
          .replace(
            'async function encodePng(output: HTMLCanvasElement) {',
            'async function encodePng(output: HTMLCanvasElement) { window.inkEditEncodes = (window.inkEditEncodes || 0) + 1;',
          )
          .replace(
            'editor.current = ed',
            `editor.current = ed; Object.assign(window, {
              benchmarkPrepareInk: ${prepare}, inkPreparations: [], inkClipboardPreparations: [],
              inkEditFixture: { editor: ed, b64Vecs, createShapeId, exportPng: () => exportImage('copy') }
            })`,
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
      globalThis.inkEditWrites = (globalThis.inkEditWrites || 0) + 1
    }
    clipboard.write = async ([item]) => {
      globalThis.inkEditImage = Buffer.from(await (await item.getType('image/png')).arrayBuffer())
      globalThis.inkEditWrites = (globalThis.inkEditWrites || 0) + 1
    }
  })
  const setup = await page.evaluate(
    ({ shapeCount, pointCount, svgMethod, distinctPressure }) => {
      const { editor, b64Vecs, createShapeId } = window.inkEditFixture
      const bounds = editor.getViewportPageBounds()
      const segment = (variation) => {
        const [bendRate, bendHeight, pressureRate] =
          variation === null
            ? [0.18, 6, 0.08]
            : [0.12 + variation * 0.07, 3 + variation * 5, 0.05 + variation * 0.06]
        return {
          type: 'free',
          dim: 3,
          path: b64Vecs.encodePoints(
            Array.from({ length: pointCount }, (_, i) => ({
              x: i * 0.77,
              y: Math.sin(i * bendRate) * bendHeight,
              z: 0.5 + Math.cos(i * pressureRate) * 0.2,
            })),
            3,
          ),
        }
      }
      const sharedSegment = segment(null)
      const stroke = (id, x, y, color = 'black', type = 'draw', variation = null) => ({
        id: createShapeId(id),
        type,
        x,
        y,
        props: {
          segments: [variation === null ? sharedSegment : segment(variation)],
          isComplete: true,
          isPen: true,
          color,
        },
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
          distinctPressure ? ((i * 3511) % 8191) / 8191 : null,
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
          distinctPressure ? 0.5 : null,
        )
      const render = editor[svgMethod].bind(editor)
      const renders = (window.inkEditRenders = [])
      window.benchmarkCopyBuffer = async (blob) => {
        const start = performance.now()
        const bytes = await blob.arrayBuffer()
        window.inkEditPhases?.push(['copyBuffer', performance.now() - start])
        return bytes
      }
      window.benchmarkCopy = async (send, data) => {
        window.inkEditCopyBytes.push(typeof data === 'number' ? 0 : data.byteLength)
        const start = performance.now()
        const result = await send(data)
        window.inkEditPhases?.push(['copyToMain', performance.now() - start])
        return result
      }
      window.benchmarkPrepareCopy = async (send, data) => {
        const revision = await send(data)
        window.inkClipboardPreparations.push({ revision, ready: performance.now() })
        return revision
      }
      editor[svgMethod] = async (ids, options) => {
        const start = performance.now()
        const result = await render(ids, options)
        renders.push({
          count: ids.length,
          elapsedMs: performance.now() - start,
          // The fixture's pen paths and style attributes are ASCII.
          bytes: result.svg?.length ?? result.blob.size,
        })
        return result
      }
      return { shapeCount: editor.getCurrentPageShapeIds().size }
    },
    { shapeCount, pointCount, svgMethod, distinctPressure },
  )
  assert.equal(setup.shapeCount, shapeCount)

  async function copy(full = false) {
    await app.evaluate(() => {
      globalThis.inkEditImage = undefined
    })
    const result = await page.evaluate(
      async ({ full, profile }) => {
        window.benchmarkFullInk = full
        window.inkEditCopyBytes = []
        if (profile) window.inkEditPhases = []
        const renders = window.inkEditRenders
        const beforeEncodes = window.inkEditEncodes || 0
        const start = performance.now()
        const offset = renders.length
        await window.inkEditFixture.exportPng()
        window.benchmarkFullInk = false
        return {
          elapsedMs: performance.now() - start,
          renders: renders.slice(offset),
          encodes: (window.inkEditEncodes || 0) - beforeEncodes,
          copyBytes: window.inkEditCopyBytes,
          phases: profile ? window.inkEditPhases : undefined,
        }
      },
      { full, profile },
    )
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
      const samePixels = a.equals(b)
      let mismatch
      if (sameSize && !samePixels) {
        const leftTop = [width, height]
        const rightBottom = [-1, -1]
        let pixels = 0
        let maxDifference = 0
        for (let i = 0; i < a.length; i += 4) {
          const difference = Math.max(
            Math.abs(a[i] - b[i]),
            Math.abs(a[i + 1] - b[i + 1]),
            Math.abs(a[i + 2] - b[i + 2]),
            Math.abs(a[i + 3] - b[i + 3]),
          )
          if (!difference) continue
          pixels++
          maxDifference = Math.max(maxDifference, difference)
          const x = (i / 4) % width
          const y = Math.floor(i / 4 / width)
          leftTop[0] = Math.min(leftTop[0], x)
          leftTop[1] = Math.min(leftTop[1], y)
          rightBottom[0] = Math.max(rightBottom[0], x)
          rightBottom[1] = Math.max(rightBottom[1], y)
        }
        mismatch = { pixels, maxDifference, leftTop, rightBottom }
      }
      return { sameSize, width, height, samePixels, mismatch }
    })
    assert.ok(
      comparison.sameSize && comparison.samePixels,
      `${label}: ${JSON.stringify(comparison)}`,
    )
  }
  if (distinctPressure)
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    )
  const first = await copy()
  if (canRecallPng)
    await app.evaluate(() => {
      globalThis.inkEditFirstPng = globalThis.inkEditImage
    })
  const edits = []
  for (let i = 0; i < 8; i++) {
    await page.evaluate((i) => {
      const { editor, createShapeId } = window.inkEditFixture
      const stroke = window.makeEditedStroke(Math.floor(i / 4))
      if (i % 4 === 0) {
        editor.markHistoryStoppingPoint('append temporary ink')
        editor.createShape(stroke)
      }
      if (i % 4 === 1)
        editor.updateShape({ id: stroke.id, type: stroke.type, props: { color: 'red' } })
      if (i % 4 === 2) editor.updateShape({ id: stroke.id, type: stroke.type, x: stroke.x + 115 })
      if (i === 3) editor.deleteShape(createShapeId('edited-0'))
      if (i === 7) editor.undo()
    }, i)
    const result = await copy()
    edits.push(result)
    if (canRecallPng && i % 4 === 3) {
      const retainedBytes =
        first.copyBytes[0] +
        edits.slice(-4, -1).reduce((sum, edit) => sum + edit.copyBytes.at(-1), 0)
      if (retainedBytes <= 8_000_000) {
        assert.equal(result.encodes, 0, 'Restoring a recent canvas should skip PNG encoding')
        if (clipboardHistorySize >= 4) assert.deepEqual(result.copyBytes, [0])
        assert.ok(
          await app.evaluate(() => globalThis.inkEditFirstPng.equals(globalThis.inkEditImage)),
          'Restoring a recent canvas should reuse its exact PNG bytes',
        )
      }
    }
  }
  assert.equal(first.renders[0].count, shapeCount)
  const incremental = first.renders[0].bytes <= freehandLimit
  if (incremental) {
    assert.deepEqual(
      edits.map(({ renders }) => renders.map(({ count }) => count)),
      [[1], [1], [1], [], [1], [1], [1], []],
    )
  }
  await app.evaluate(() => {
    globalThis.inkEditUnchangedPng = globalThis.inkEditImage
  })
  const offscreen = []
  for (let i = 0; i < 6; i++) {
    await page.evaluate((i) => {
      const { editor } = window.inkEditFixture
      editor.createShape({ ...window.makeEditedStroke(50 + i), x: 8000 + i * 20, y: 4000 })
    }, i)
    const result = await copy()
    if (canReuseOffscreenPng && incremental) assert.equal(result.encodes, 0)
    if (canReuseClipboardImage && incremental) assert.deepEqual(result.copyBytes, [0])
    assert.equal(
      await app.evaluate(() => {
        const bytes = (image) => (Buffer.isBuffer(image) ? image : image.toPNG())
        return bytes(globalThis.inkEditUnchangedPng).equals(bytes(globalThis.inkEditImage))
      }),
      true,
      'Offscreen ink must preserve the exact clipboard PNG',
    )
    offscreen.push(result)
  }
  if (canReuseClipboardImage && incremental) {
    await page.evaluate(async (limit) => {
      const png = await new Promise((resolve) =>
        document.createElement('canvas').toBlob(resolve, 'image/png'),
      )
      const bytes = await png.arrayBuffer()
      for (let i = 0; i < limit; i++) await window.desktop.copy(bytes)
    }, clipboardHistorySize)
    const retried = await copy()
    assert.equal(retried.encodes, 0)
    assert.equal(retried.copyBytes.length, 2)
    assert.equal(retried.copyBytes[0], 0)
    assert.ok(retried.copyBytes[1] > 0)
    assert.ok(
      await app.evaluate(() => globalThis.inkEditUnchangedPng.equals(globalThis.inkEditImage)),
      'A stale copy revision must fall back to the original PNG bytes',
    )
  }
  const prepared = []
  if (prepare) {
    async function addVisibleInk(index) {
      return page.evaluate((index) => {
        const start = performance.now()
        window.inkEditFixture.editor.createShape(window.makeEditedStroke(index))
        return start
      }, index)
    }
    async function waitForPreparedClipboard(addedAt) {
      const prepared = await page.waitForFunction(
        (addedAt) => {
          const last = window.inkClipboardPreparations.at(-1)
          return last?.revision > 0 && last.ready > addedAt && last
        },
        addedAt,
        { timeout: 2000 },
      )
      return prepared.jsonValue()
    }
    for (let i = 0; i < 5; i++) {
      const writes = await app.evaluate(() => globalThis.inkEditWrites)
      const addedAt = await addVisibleInk(20 + i)
      const ready = await page.waitForFunction(
        (addedAt) =>
          window.inkPreparations.at(-1)?.ready > addedAt && window.inkPreparations.at(-1).ready,
        addedAt,
        { timeout: 2000 },
      )
      const readyAt = await ready.jsonValue()
      const clipboard = canPrepareClipboard ? await waitForPreparedClipboard(addedAt) : null
      assert.equal(
        await app.evaluate(() => globalThis.inkEditWrites),
        writes,
        'Background preparation should not touch the clipboard',
      )
      const result = await copy()
      assert.equal(result.encodes, 0, 'Copy should reuse the prepared encoding')
      assert.deepEqual(result.renders, [], 'Copy should skip SVG rendering after preparation')
      if (clipboard) assert.deepEqual(result.copyBytes, [0], 'Copy should send only the token')
      prepared.push({
        ...result,
        editToReadyMs: +(readyAt - addedAt).toFixed(1),
        ...(clipboard ? { editToClipboardReadyMs: +(clipboard.ready - addedAt).toFixed(1) } : {}),
      })
      if (clipboard && i === 0) {
        const repeat = await copy()
        assert.deepEqual(repeat.copyBytes, [0], 'Copied tokens should enter the normal history')
      }
      await compareWithFullRender('prepared edit')
    }
    if (canPrepareClipboard) {
      const addedAt = await addVisibleInk(26)
      await waitForPreparedClipboard(addedAt)
      const writes = await app.evaluate(() => globalThis.inkEditWrites)
      const replacement = await page.evaluate(async () => {
        const canvas = document.createElement('canvas')
        const blob = await new Promise((resolve) => canvas.toBlob(resolve))
        const token = await window.desktop.prepareCopy(await blob.arrayBuffer())
        return token
      })
      assert.ok(replacement > 0, 'A second preparation should replace the unused token')
      assert.equal(await app.evaluate(() => globalThis.inkEditWrites), writes)
      const fallback = await copy()
      assert.equal(fallback.encodes, 0)
      assert.equal(fallback.copyBytes.length, 2)
      assert.equal(fallback.copyBytes[0], 0)
      assert.ok(fallback.copyBytes[1] > 0, 'An expired prepared token should send the original PNG')
      await compareWithFullRender('copy after prepared token replacement')
    }
    async function pausePreparation() {
      await page.evaluate(() => {
        const { editor } = window.inkEditFixture
        window.releasePreparedInk = null
        const render = editor.getSvgString.bind(editor)
        editor.getSvgString = async (...args) => {
          editor.getSvgString = render
          const svg = await render(...args)
          await new Promise((resolve) => {
            window.releasePreparedInk = resolve
          })
          return svg
        }
      })
    }
    await pausePreparation()
    await addVisibleInk(30)
    await page.waitForFunction(() => window.releasePreparedInk, null, { timeout: 2000 })
    const sharedCopy = copy()
    await page.waitForFunction(() => window.sharedPreparation, null, { timeout: 2000 })
    await page.evaluate(() => window.releasePreparedInk())
    assert.equal((await sharedCopy).encodes, 1)
    await compareWithFullRender('copy while preparing the same edit')

    // The next edit lands after SVG preparation starts and before its result is available.
    await pausePreparation()
    await addVisibleInk(31)
    await page.waitForFunction(() => window.releasePreparedInk, null, { timeout: 2000 })
    const superseded = await page.evaluate(() => window.inkPreparations.length - 1)
    await addVisibleInk(32)
    await page.evaluate(() => window.releasePreparedInk())
    await copy()
    await compareWithFullRender('edit during preparation')
    assert.ok(
      await page.evaluate((index) => window.inkPreparations[index].canceled, superseded),
      'Preparing a superseded edit should stop before encoding',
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
    'filled',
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
      if (edit === 'filled')
        editor.updateShape({
          id: stroke.id,
          type: stroke.type,
          props: { isClosed: true, fill: 'solid' },
        })
      if (edit === 'mixed')
        editor.createShape({ type: 'geo', x: stroke.x, y: stroke.y, props: { geo: 'rectangle' } })
    }, edit)
    const rendered = await copy()
    if (incremental && edit === 'external') assert.deepEqual(rendered.renders, [])
    if (incremental && edit === 'filled')
      assert.deepEqual(
        rendered.renders.map(({ count }) => count),
        [1],
      )
    if (incremental && edit === 'mixed') assert.ok(rendered.renders[0].count > shapeCount)
    await compareWithFullRender(edit)
  }
  const median = (runs) => {
    const durations = runs.map((run) => run.elapsedMs).sort((a, b) => a - b)
    const mid = Math.floor(durations.length / 2)
    return +(
      durations.length % 2 ? durations[mid] : (durations[mid - 1] + durations[mid]) / 2
    ).toFixed(1)
  }
  console.log(
    JSON.stringify({
      root,
      ...setup,
      pointCount,
      distinctPressure,
      first,
      medianMs: median(edits),
      visibleMedianMs: median(edits.filter((_, i) => i % 4 !== 3)),
      restoredMedianMs: median(edits.filter((_, i) => i % 4 === 3)),
      edits,
      offscreenMedianMs: median(offscreen),
      offscreen,
      ...(prepare ? { prepared, preparedCopyMedianMs: median(prepared) } : {}),
      identicalReferencePixels: true,
    }),
  )
} finally {
  await app?.close()
  await server.close()
}
