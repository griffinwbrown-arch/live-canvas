import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import { findEditorWindow } from './editor-window.mjs'

const root = path.resolve(process.argv[2] || '.')
process.chdir(root)
const buildScript = path.join(root, 'scripts', 'build-input.mjs')
if (existsSync(buildScript)) {
  const { buildInput } = await import(pathToFileURL(buildScript))
  await buildInput()
}

const port = 18442
const server = await createServer({ root, server: { port } })
await server.listen()
const cold = []
const warm = []

function median(samples) {
  const values = [...samples].sort((a, b) => a - b)
  return +(
    (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) /
    2
  ).toFixed(2)
}

try {
  for (let run = 0; run < 5; run++) {
    const app = await electron.launch({
      args: ['.', '--test'],
      env: { ...process.env, LIVE_CANVAS_DEV: `http://127.0.0.1:${port}` },
    })
    try {
      const page = await findEditorWindow(app)
      await page.waitForSelector('.tl-canvas')
      await app.evaluate(async ({ BrowserWindow }) => {
        const target = new BrowserWindow({ width: 400, height: 300, show: false })
        await target.loadURL('data:text/html,<title>Pointer performance fixture</title>')
        target.showInactive()
      })
      const samples = await page.evaluate(async () => {
        const desktop = window.desktop
        const sources = await desktop.sources()
        const source = sources.find((entry) => entry.name === 'Pointer performance fixture')
        if (!source) return null
        await desktop.selectSource(source.id)
        const durations = []
        for (let i = 0; i < 5; i++) {
          const start = performance.now()
          await desktop.setControl(source.id)
          durations.push(+(performance.now() - start).toFixed(2))
          await desktop.setControl(null)
        }
        return durations
      })
      assert.ok(samples, 'Expected the controlled-window fixture')
      cold.push(samples[0])
      warm.push(...samples.slice(1))
    } finally {
      await app.close()
    }
  }
  console.log(JSON.stringify({ root, coldMs: median(cold), warmMs: median(warm), cold, warm }))
} finally {
  await server.close()
}
