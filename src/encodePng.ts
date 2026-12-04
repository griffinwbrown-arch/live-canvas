export async function encodeInWorker(canvas: HTMLCanvasElement, worker: Worker) {
  const bitmap = await createImageBitmap(canvas)
  return new Promise<Blob>((resolve, reject) => {
    const timeout = window.setTimeout(fail, 5000)
    function cleanup() {
      window.clearTimeout(timeout)
      worker.removeEventListener('message', receive)
      worker.removeEventListener('error', fail)
      worker.removeEventListener('messageerror', fail)
    }
    function receive({ data }: MessageEvent<Blob | null>) {
      if (!data) return fail()
      cleanup()
      resolve(data)
    }
    function fail() {
      cleanup()
      bitmap.close()
      reject(new Error('The PNG worker could not encode the image.'))
    }
    worker.addEventListener('message', receive)
    worker.addEventListener('error', fail)
    worker.addEventListener('messageerror', fail)
    try {
      worker.postMessage(bitmap, [bitmap])
    } catch {
      fail()
    }
  })
}
