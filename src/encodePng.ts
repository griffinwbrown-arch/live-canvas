let nextRequestId = 0

export async function encodeInWorker(canvas: HTMLCanvasElement, worker: Worker) {
  const bitmap = await createImageBitmap(canvas)
  const id = ++nextRequestId
  return new Promise<Blob>((resolve, reject) => {
    const timeout = window.setTimeout(fail, 5000)
    function cleanup() {
      window.clearTimeout(timeout)
      worker.removeEventListener('message', receive)
      worker.removeEventListener('error', fail)
      worker.removeEventListener('messageerror', fail)
    }
    function receive({ data }: MessageEvent<{ id: number; blob: Blob | null }>) {
      if (data.id !== id) return
      if (!data.blob) return fail()
      cleanup()
      resolve(data.blob)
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
      worker.postMessage({ id, bitmap }, [bitmap])
    } catch {
      fail()
    }
  })
}
