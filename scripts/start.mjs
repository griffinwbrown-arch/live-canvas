import { spawn } from 'node:child_process'
import electron from 'electron'
import { buildInput } from './build-input.mjs'

await buildInput()
const child = spawn(electron, ['.', ...process.argv.slice(2)], { stdio: 'inherit' })
child.on('error', (error) => {
  console.error(error.message)
  process.exitCode = 1
})
child.on('exit', (code) => {
  process.exitCode = code ?? 1
})
process.on('SIGINT', () => child.kill())
