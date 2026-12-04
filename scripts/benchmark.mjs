import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
const profileExport = process.env.LIVE_CANVAS_PROFILE_EXPORT === '1'
const hiddenExport = process.env.LIVE_CANVAS_HIDDEN_EXPORT === '1'
const offscreenExport = process.env.LIVE_CANVAS_OFFSCREEN_EXPORT === '1'
const staticExport = offscreenExport || process.env.LIVE_CANVAS_STATIC_EXPORT === '1'
const holdSaveDialog = process.env.LIVE_CANVAS_HOLD_SAVE_DIALOG === '1'
process.chdir(root)
const outputDirectory = path.join(root, 'test-results')
await mkdir(outputDirectory, { recursive: true })
const pngDirectory = await mkdtemp(path.join(outputDirectory, 'performance-'))
const port = 18437
const server = await createServer({
  root,
  server: { port },
  plugins: offscreenExport
    ? [
        {
          name: 'offscreen-export-fixture',
          enforce: 'pre',
          transform(code, id) {
            if (!id.replaceAll('\\', '/').endsWith('/src/main.tsx')) return
            return (
              "import { createShapeId } from 'tldraw'\n" +
              code.replace(
                'editor.current = ed',
                'editor.current = ed; window.addBenchmarkOffscreenStroke = () => {' +
                  ' const stroke = ed.getCurrentPageShapes().find((shape) => shape.type === "draw");' +
                  ' const { maxX, maxY } = ed.getViewportPageBounds();' +
                  ' ed.createShape({ id: createShapeId(), type: "draw", x: maxX + 10000, y: maxY + 10000, props: stroke.props });' +
                  ' }',
              )
            )
          },
        },
      ]
    : [],
})
await server.listen()
const origin = `http://127.0.0.1:${port}`
let app

function report(workload, samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return { workload, medianMs: +median.toFixed(1), samplesMs: samples.map((n) => +n.toFixed(1)) }
}

function reportPrompt(workload, samples) {
  const result = report(workload, samples)
  // The renderer and main process can round the same Windows clock tick differently.
  const withResolution = (ms) => (ms < 2 ? '<2' : ms)
  return {
    ...result,
    medianMs: withResolution(result.medianMs),
    samplesMs: result.samplesMs.map(withResolution),
  }
}

try {
  const start = performance.now()
  app = await electron.launch({
    args: ['.', '--test'],
    cwd: root,
    env: { ...process.env, LIVE_CANVAS_DEV: origin },
  })
  const page = await findEditorWindow(app)
  await page.waitForSelector('.tl-canvas')
  const startup = performance.now() - start
  await app.evaluate(
    ({ BrowserWindow, dialog, ipcMain, nativeImage }, { outputPath, profile, holdSaveDialog }) => {
      BrowserWindow.getAllWindows()
        .find((win) => win.getTitle() === 'Live Canvas')
        .showInactive()
      ipcMain.removeHandler('sources')
      ipcMain.handle('sources', () => [
        { id: 'screen:benchmark', name: 'Benchmark', thumbnail: '' },
      ])
      ipcMain.removeHandler('select-source')
      ipcMain.handle('select-source', () => {})
      if (profile) {
        for (const method of ['createFromBuffer', 'createFromDataURL']) {
          const decode = nativeImage[method].bind(nativeImage)
          nativeImage[method] = (...args) => {
            const start = performance.now()
            try {
              return decode(...args)
            } finally {
              globalThis.benchmarkPngValidationMs = performance.now() - start
              globalThis.benchmarkPngValidatedAt = performance.now()
            }
          }
        }
      }
      let saveCount = 0
      dialog.showSaveDialog = async () => {
        globalThis.lastBenchmarkDialogAt = Date.now()
        globalThis.lastBenchmarkPngPath = `${outputPath}/benchmark-${++saveCount}.png`
        if (holdSaveDialog) await new Promise((resolve) => setTimeout(resolve, 200))
        globalThis.lastBenchmarkDialogAcceptedAt = performance.now()
        return { canceled: false, filePath: globalThis.lastBenchmarkPngPath }
      }
      if (holdSaveDialog) {
        const { promises } = process.getBuiltinModule('node:fs')
        const writeFile = promises.writeFile.bind(promises)
        promises.writeFile = async (file, ...args) => {
          const result = await writeFile(file, ...args)
          if (file === globalThis.lastBenchmarkPngPath)
            globalThis.benchmarkFileWrittenAt = performance.now()
          return result
        }
      }
    },
    { outputPath: pngDirectory, profile: profileExport || holdSaveDialog, holdSaveDialog },
  )
  await page.evaluate((profile) => {
    const stats = { framesCopied: 0, measurements: [], start: 0, video: null }
    window.benchmark = stats
    const drawImage = CanvasRenderingContext2D.prototype.drawImage
    CanvasRenderingContext2D.prototype.drawImage = function (...args) {
      if (args[0] instanceof HTMLVideoElement) {
        stats.video = args[0]
        stats.framesCopied++
      }
      return drawImage.apply(this, args)
    }
    if (profile) {
      const toBlob = HTMLCanvasElement.prototype.toBlob
      HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
        const start = performance.now()
        stats.composeMs = start - stats.start
        return toBlob.call(
          this,
          (blob) => {
            stats.encodeMs = performance.now() - start
            callback(blob)
          },
          ...args,
        )
      }
      const postMessage = Worker.prototype.postMessage
      Worker.prototype.postMessage = function (value, ...args) {
        if (value instanceof ImageBitmap || value?.bitmap instanceof ImageBitmap) {
          const start = performance.now()
          stats.composeMs = start - stats.start
          const onEncoded = ({ data }) => {
            if (data?.id !== value.id) return
            this.removeEventListener('message', onEncoded)
            stats.encodeMs = performance.now() - start
          }
          this.addEventListener('message', onEncoded)
        }
        return postMessage.call(this, value, ...args)
      }
    }
    document.addEventListener(
      'pointerup',
      (e) => {
        if (e.target.closest('.selection-layer,.save-button,.source-grid')) {
          stats.start = performance.now()
          stats.startedAt = Date.now()
          stats.composeMs = null
          stats.encodeMs = null
        }
      },
      true,
    )
    const announced = document.querySelector('[role="status"]')
    let previous = ''
    new MutationObserver(() => {
      const text = announced.textContent
      if (text === previous) return
      previous = text
      if (text.startsWith('Saved benchmark-') || text.startsWith('Live picture.'))
        stats.measurements.push(performance.now() - stats.start)
    }).observe(announced, { childList: true, characterData: true, subtree: true })

    const source = document.createElement('canvas')
    source.width = 3840
    source.height = 2160
    const ctx = source.getContext('2d', { alpha: false })
    ctx.fillStyle = '#dde9ef'
    ctx.fillRect(0, 0, source.width, source.height)
    for (let row = 0; row < 36; row++) {
      for (let col = 0; col < 8; col++) {
        ctx.fillStyle = (row + col) % 2 ? '#24364b' : '#6e8595'
        ctx.font = '28px sans-serif'
        ctx.fillText(`${row + 1}  Reference window  ${col + 1}`, col * 480 + 16, row * 58 + 45)
      }
    }
    const stream = source.captureStream(30)
    let frame = 0
    setInterval(() => {
      ctx.fillStyle = `rgb(${frame++ % 255},90,135)`
      ctx.fillRect(3400, 1930, 160, 90)
    }, 1000 / 30)
    navigator.mediaDevices.getDisplayMedia = async () => stream
  }, profileExport)

  const bar = page.getByRole('toolbar', { name: 'Canvas toolbar' })
  await bar.getByRole('button', { name: 'Source options' }).click()
  await page.getByRole('button', { name: 'Choose screen or window' }).click()
  await page.locator('.source-grid button').first().click()
  await page.waitForFunction(() => window.benchmark.measurements.length === 1)
  const capture = await page.evaluate(() => window.benchmark.measurements[0])
  await page.waitForTimeout(1000)

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const tasks = async () =>
    (await cdp.send('Performance.getMetrics')).metrics.find(
      (entry) => entry.name === 'TaskDuration',
    ).value
  const live = []
  for (
    let i = 0;
    i < (profileExport || hiddenExport || staticExport || holdSaveDialog ? 0 : 3);
    i++
  ) {
    const taskStart = await tasks()
    const playback = await page.evaluate(async () => {
      const stats = window.benchmark
      const video = document.querySelector('.picture video') || stats.video
      const copies = stats.framesCopied
      const frames = video.getVideoPlaybackQuality().totalVideoFrames
      await new Promise((resolve) => setTimeout(resolve, 5000))
      return {
        copiedFrames: stats.framesCopied - copies,
        videoFrames: video.getVideoPlaybackQuality().totalVideoFrames - frames,
      }
    })
    live.push({ ...playback, rendererTaskMs: +(((await tasks()) - taskStart) * 1000).toFixed(1) })
  }
  await cdp.detach()

  const viewport = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }))
  await bar.getByRole('button', { name: 'Pen', exact: true }).click()
  for (let i = 0; i < 8; i++) {
    await page.mouse.move(viewport.w * 0.25, viewport.h * (0.4 + i * 0.01))
    await page.mouse.down()
    await page.mouse.move(viewport.w * 0.65, viewport.h * (0.47 + i * 0.01), { steps: 8 })
    await page.mouse.up()
  }
  await page.waitForFunction(() => document.querySelectorAll('.tl-shape').length === 8)
  if (staticExport) await bar.getByRole('button', { name: 'Freeze', exact: true }).click()
  const snipSamples = []
  const fullSamples = []
  const snipPrompts = []
  const fullPrompts = []
  const snipStages = []
  const fullStages = []
  const confirmationSamples = []
  const workloads = hiddenExport
    ? [
        [
          fullSamples,
          () =>
            page.evaluate(() => {
              window.benchmark.start = performance.now()
              window.benchmark.startedAt = Date.now()
              document.querySelector('.save-button').click()
            }),
        ],
      ]
    : staticExport || holdSaveDialog
      ? [[fullSamples, () => page.locator('.save-button').click()]]
      : [
          [
            snipSamples,
            async () => {
              await bar.getByRole('button', { name: 'Save options' }).click()
              await page.getByRole('button', { name: 'Save snip' }).click()
              await page.mouse.move(viewport.w * 0.43, viewport.h * 0.45)
              await page.mouse.down()
              await page.mouse.move(viewport.w * 0.48, viewport.h * 0.49)
              await page.mouse.up()
            },
          ],
          [fullSamples, () => page.locator('.save-button').click()],
        ]
  if (hiddenExport) {
    const visible = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((item) => item.getTitle() === 'Live Canvas')
      win.hide()
      return win.isVisible()
    })
    assert.equal(visible, false, 'The native editor must be hidden for this export workload')
  }
  let firstStaticPng
  for (let i = 0; i < (hiddenExport ? 3 : 6); i++) {
    for (const [samples, trigger] of workloads) {
      if (profileExport || holdSaveDialog)
        await app.evaluate(() => {
          globalThis.benchmarkPngValidationMs = null
          globalThis.benchmarkPngValidatedAt = null
        })
      const next = 2 + snipSamples.length + fullSamples.length
      if (offscreenExport && i > 0) await page.evaluate(() => window.addBenchmarkOffscreenStroke())
      await trigger()
      await page.waitForFunction((count) => window.benchmark.measurements.length === count, next, {
        polling: 20,
      })
      samples.push(await page.evaluate(() => window.benchmark.measurements.at(-1)))
      const startedAt = await page.evaluate(() => window.benchmark.startedAt)
      const promptAt = await app.evaluate(() => globalThis.lastBenchmarkDialogAt)
      const prompts = samples === snipSamples ? snipPrompts : fullPrompts
      prompts.push(promptAt - startedAt)
      const size = await app.evaluate(({ nativeImage }) =>
        nativeImage.createFromPath(globalThis.lastBenchmarkPngPath).getSize(),
      )
      assert.ok(size.width > 0 && size.height > 0)
      if (holdSaveDialog) {
        const confirmed = await app.evaluate(() => ({
          duration: globalThis.benchmarkFileWrittenAt - globalThis.lastBenchmarkDialogAcceptedAt,
          validatedBeforeConfirm:
            globalThis.benchmarkPngValidatedAt !== null &&
            globalThis.benchmarkPngValidatedAt <= globalThis.lastBenchmarkDialogAcceptedAt,
        }))
        assert.ok(confirmed.duration >= 0)
        confirmationSamples.push(confirmed)
      }
      if (staticExport) {
        const output = await app.evaluate(() => globalThis.lastBenchmarkPngPath)
        const contents = await readFile(output)
        assert.ok(
          !firstStaticPng || firstStaticPng.equals(contents),
          'Repeated frozen saves changed PNG bytes',
        )
        firstStaticPng ??= contents
      }
      if (profileExport) {
        const { composeMs, encodeMs } = await page.evaluate(() => ({
          composeMs: window.benchmark.composeMs,
          encodeMs: window.benchmark.encodeMs,
        }))
        const validateMs = await app.evaluate(() => globalThis.benchmarkPngValidationMs)
        const stages = samples === snipSamples ? snipStages : fullStages
        stages.push({ composeMs, encodeMs, validateMs })
      }
    }
  }

  console.log(
    JSON.stringify({ root, startupMs: +startup.toFixed(1), captureMs: +capture.toFixed(1), live }),
  )
  if (!hiddenExport && !staticExport && !holdSaveDialog) {
    console.log(
      JSON.stringify(report('4K source, 5% by 4% snip, 8 pen strokes', snipSamples.slice(1))),
    )
    console.log(
      JSON.stringify(
        reportPrompt('4K source, snip, time to save dialog request', snipPrompts.slice(1)),
      ),
    )
  }
  const fullLabel = holdSaveDialog
    ? '4K source, full export, 200 ms simulated save picker'
    : offscreenExport
      ? '4K source, frozen save after offscreen pen edits'
      : staticExport
        ? '4K source, repeated frozen save, 8 pen strokes'
        : hiddenExport
          ? '4K source, full export, hidden editor'
          : '4K source, full export, 8 pen strokes'
  if (staticExport)
    console.log(JSON.stringify(report('First frozen save', fullSamples.slice(0, 1))))
  console.log(JSON.stringify(report(fullLabel, fullSamples.slice(1))))
  console.log(
    JSON.stringify(reportPrompt(`${fullLabel}, time to save dialog request`, fullPrompts.slice(1))),
  )
  if (holdSaveDialog) {
    const samples = confirmationSamples.slice(1)
    console.log(
      JSON.stringify({
        ...report(
          '4K source, save confirmation to file write',
          samples.map(({ duration }) => duration),
        ),
        validatedBeforeConfirm: samples.filter(
          ({ validatedBeforeConfirm }) => validatedBeforeConfirm,
        ).length,
      }),
    )
  }
  if (profileExport) {
    for (const [workload, stages] of [
      ['snip', snipStages],
      ['full export', fullStages],
    ]) {
      for (const stage of ['composeMs', 'encodeMs', 'validateMs']) {
        const samples = stages
          .slice(1)
          .map((sample) => sample[stage])
          .filter(Number.isFinite)
        if (samples.length) console.log(JSON.stringify(report(`${workload} ${stage}`, samples)))
      }
      if (staticExport && stages.length)
        console.log(
          JSON.stringify({
            workload,
            repeatedEncodes: stages.slice(1).filter((sample) => Number.isFinite(sample.encodeMs))
              .length,
            repeatedNativeDecodes: stages
              .slice(1)
              .filter((sample) => Number.isFinite(sample.validateMs)).length,
          }),
        )
    }
  }
} finally {
  await app?.close()
  await server.close()
}
