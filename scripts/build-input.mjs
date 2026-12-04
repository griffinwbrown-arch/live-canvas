import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const source = fileURLToPath(new URL('../electron/InputBridge.cs', import.meta.url))
const outputDir = fileURLToPath(new URL('../packaging/input/', import.meta.url))
const target = path.join(outputDir, 'InputBridge.exe')

export async function buildInput() {
  if (process.platform !== 'win32') return

  const [code, buildScript, cached] = await Promise.all([
    fs.stat(source),
    fs.stat(fileURLToPath(import.meta.url)),
    fs.stat(target).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return null
    }),
  ])
  if (
    cached?.isFile() &&
    cached.size &&
    cached.mtimeMs >= Math.max(code.mtimeMs, buildScript.mtimeMs)
  )
    return

  const windows = process.env.SystemRoot || process.env.WINDIR
  if (!windows) throw Error('Windows could not locate its .NET Framework C# compiler.')
  const compiler = path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  await fs.mkdir(outputDir, { recursive: true })
  const temporary = await fs.mkdtemp(path.join(outputDir, 'build-'))
  const compiled = path.join(temporary, 'InputBridge.exe')
  try {
    await promisify(execFile)(
      compiler,
      ['/nologo', '/target:exe', '/platform:anycpu', '/optimize+', `/out:${compiled}`, source],
      { windowsHide: true },
    )
    await fs.rename(compiled, target)
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw Error('The Windows .NET Framework C# compiler is required to build pointer control.', {
        cause: error,
      })
    }
    throw Error(error.stdout?.trim() || error.stderr?.trim() || error.message, { cause: error })
  } finally {
    await fs.rm(compiled, { force: true })
    await fs.rmdir(temporary)
  }
}
