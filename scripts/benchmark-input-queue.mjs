import assert from 'node:assert/strict'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const hoverSamples = Number(process.env.LIVE_CANVAS_HOVER_SAMPLES || 24)
assert.ok(Number.isInteger(hoverSamples) && hoverSamples > 0 && hoverSamples <= 180)
const port = 18445
const server = await createServer({ root, server: { port, strictPort: true } })
await server.listen()
let app

try {
  app = await electron.launch({
    args: ['.', '--test'],
    env: { ...process.env, LIVE_CANVAS_DEV: `http://127.0.0.1:${port}` },
  })
  const page = await findEditorWindow(app)
  await page.waitForSelector('.tl-canvas')
  await app.evaluate(({ BrowserWindow, ipcMain }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.getTitle() === 'Live Canvas')
      .showInactive()
    for (const channel of ['sources', 'select-source', 'set-control', 'pointer-input'])
      ipcMain.removeHandler(channel)
    ipcMain.handle('sources', () => [{ id: 'screen:synthetic', name: 'Input fixture' }])
    ipcMain.handle('select-source', () => {})
    ipcMain.handle('set-control', () => {})
    ipcMain.handle('pointer-input', async (_event, input) => {
      const trial = globalThis.inputQueueTrial
      if (!trial) return
      trial.commands.push({ ...input, time: performance.now() })
      if (trial.commands.length === 1) await new Promise((resolve) => (trial.unblock = resolve))
      else await new Promise((resolve) => setTimeout(resolve, 4))
      if (input.kind === 'wheel' && input.dy === 30) trial.done?.()
    })
  })
  await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 1600
    canvas.height = 900
    const context = canvas.getContext('2d')
    const stream = canvas.captureStream(15)
    let grayscale = 8
    setInterval(() => {
      context.fillStyle = `rgb(${grayscale++ % 255},40,60)`
      context.fillRect(0, 0, canvas.width, canvas.height)
    }, 60)
    navigator.mediaDevices.getDisplayMedia = async () => stream
  })
  await page.getByRole('button', { name: 'Choose screen', exact: true }).click()
  await page.getByRole('button', { name: 'Input fixture', exact: true }).click()
  await page.locator('.mode-button.live').waitFor()
  await page.getByRole('button', { name: 'Source options' }).click()
  await page.getByRole('button', { name: 'Fit', exact: true }).click()
  await page.getByRole('button', { name: 'Interact with screen', exact: true }).click()
  await page.locator('.pointer-control:not(.starting)').waitFor()

  const results = []
  for (let trial = 0; trial < 3; trial++) {
    await app.evaluate(() => (globalThis.inputQueueTrial = { commands: [] }))
    const workload = await page.evaluate(async (samples) => {
      const surface = document.querySelector('.pointer-control')
      const rect = surface.getBoundingClientRect()
      const y = rect.top + rect.height * 0.54
      const eventAt = (fraction) => ({
        bubbles: true,
        cancelable: true,
        clientX: rect.left + rect.width * fraction,
        clientY: y,
      })
      const wheel = (deltaY) =>
        surface.dispatchEvent(new WheelEvent('wheel', { ...eventAt(0.45), deltaY }))
      const move = (fraction, buttons) =>
        surface.dispatchEvent(
          new PointerEvent('pointermove', {
            ...eventAt(fraction),
            pointerType: 'mouse',
            pointerId: 1,
            buttons,
          }),
        )
      const display = () => new Promise((resolve) => requestAnimationFrame(resolve))
      const start = performance.now()
      wheel(20)
      for (let i = 1; i <= samples; i++) {
        move(0.3 + (0.24 * i) / samples, 0)
        await display()
      }
      wheel(10)
      for (let i = 0; i < 3; i++) {
        move(0.61 + i / 20, 1)
        await display()
      }
      wheel(30)
      return performance.now() - start
    }, hoverSamples)
    const trace = await app.evaluate(async () => {
      const trial = globalThis.inputQueueTrial
      if (trial.commands[0]?.kind !== 'wheel' || !trial.unblock)
        throw Error('First wheel did not block the input queue')
      const started = performance.now()
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(Error('The final wheel did not reach the helper')),
          5000,
        )
        trial.done = () => {
          clearTimeout(timer)
          resolve()
        }
        trial.unblock()
      })
      globalThis.inputQueueTrial = null
      return { drainMs: performance.now() - started, commands: trial.commands }
    })
    const [first, boundary, last] = trace.commands.filter(({ kind }) => kind === 'wheel')
    assert.deepEqual([first.dy, boundary.dy, last.dy], [20, 10, 30])
    const hover = trace.commands.filter(({ kind, buttons }) => kind === 'move' && buttons === 0)
    const drag = trace.commands.filter(({ kind, buttons }) => kind === 'move' && buttons === 1)
    assert.ok(hover.length > 0 && hover.every(({ time }) => time < boundary.time))
    assert.ok(Math.abs(hover.at(-1).x - (first.x + 0.09)) < 0.004)
    assert.equal(drag.length, 3)
    assert.ok(drag.every(({ time }) => time > boundary.time && time < last.time))
    results.push({
      workMs: +workload.toFixed(1),
      drainMs: +trace.drainMs.toFixed(1),
      hoverUpdates: hover.length,
      dragUpdates: drag.length,
    })
  }
  console.log(JSON.stringify({ root, hoverSamples, results }))
} finally {
  await app?.close()
  await server.close()
}
