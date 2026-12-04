import { setTimeout as delay } from 'node:timers/promises'

export async function findEditorWindow(app) {
  const deadline = performance.now() + 15000
  do {
    const page = app.windows().find((window) => {
      const url = window.url()
      return url.startsWith('live-canvas://') || url.startsWith('http://127.0.0.1:')
    })
    if (page) return page
    await delay(20)
  } while (performance.now() < deadline)
  throw new Error('Live Canvas did not open its editor window.')
}
