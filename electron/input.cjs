const { spawn } = require('node:child_process')
const path = require('node:path')
const { app } = require('electron')
class InputBridge {
  constructor() {
    this.child = null
    this.pending = new Map()
    this.sequence = 0
    this.ready = null
    this.started = false
  }
  start() {
    if (this.ready) return this.ready
    if (process.platform !== 'win32')
      return Promise.reject(Error('Pointer control is available on Windows.'))
    this.ready = new Promise((resolve, reject) => {
      const helper = app.isPackaged
        ? path.join(process.resourcesPath, 'input', 'InputBridge.exe')
        : path.join(__dirname, '../packaging/input/InputBridge.exe')
      const child = (this.child = spawn(helper, [], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }))
      let output = '',
        errors = ''
      const timeout = setTimeout(() => {
        reject(Error('Pointer control could not start.'))
        child.kill()
      }, 15000)
      child.stderr.on('data', (chunk) => {
        errors = (errors + chunk.toString()).slice(-4000)
      })
      child.stdout.on('data', (chunk) => {
        output += chunk.toString()
        let end
        while ((end = output.indexOf('\n')) !== -1) {
          const line = output.slice(0, end).trim()
          output = output.slice(end + 1)
          if (line === 'READY') {
            clearTimeout(timeout)
            if (this.child === child) this.started = true
            resolve(child)
            continue
          }
          const [id, status, message] = line.split('\t'),
            pending = this.pending.get(id)
          if (pending) {
            this.pending.delete(id)
            clearTimeout(pending.timeout)
            status === 'OK'
              ? pending.resolve(message)
              : pending.reject(Error(message || 'Pointer input failed.'))
          }
        }
      })
      const fail = (error) => {
        if (this.child !== child) return
        clearTimeout(timeout)
        reject(error)
        this.ready = null
        this.child = null
        this.started = false
        for (const p of this.pending.values()) {
          clearTimeout(p.timeout)
          p.reject(error)
        }
        this.pending.clear()
      }
      child.stdin.on('error', fail)
      child.on('error', (error) => {
        if (error.code === 'ENOENT') {
          fail(
            Error(
              app.isPackaged
                ? 'The installed pointer control helper is missing. Reinstall Live Canvas.'
                : 'The pointer control helper is missing. Start Live Canvas with pnpm dev or pnpm start.',
            ),
          )
        } else fail(error)
      })
      child.on('exit', () => fail(Error(errors || 'Pointer control stopped.')))
    })
    return this.ready
  }
  async send(fields) {
    const child = await this.start()
    if (this.child !== child) throw Error('Pointer control stopped.')
    const id = String(++this.sequence)
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(Error('Pointer input timed out.'))
      }, 3000)
      this.pending.set(id, { resolve, reject, timeout })
      child.stdin.write([id, ...fields].join('\t') + '\n')
    })
  }
  async describeWindows(handles) {
    const data = await this.send(['describe-windows', ...handles])
    const windows = new Map()
    for (const record of (data ?? '').split(';')) {
      if (!record) continue
      const [id, owner, title] = record.split('|')
      windows.set(id, { owner, title: Buffer.from(title, 'base64').toString('utf8') })
    }
    return windows
  }
  release() {
    return this.started ? this.send(['release']) : Promise.resolve()
  }
  close() {
    if (this.child) this.child.stdin.end()
  }
}
module.exports = { InputBridge }
