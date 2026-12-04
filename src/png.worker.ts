self.onmessage = async ({
  data: { id, bitmap },
}: MessageEvent<{ id: number; bitmap: ImageBitmap }>) => {
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const output = canvas.getContext('bitmaprenderer', { alpha: false })
    if (output) {
      output.transferFromImageBitmap(bitmap)
    } else {
      const context = canvas.getContext('2d', { alpha: false })
      if (!context) throw new Error('Could not create an export canvas.')
      context.drawImage(bitmap, 0, 0)
      bitmap.close()
    }
    const blob = await canvas.convertToBlob({ type: 'image/png' })
    self.postMessage({ id, blob })
  } catch {
    bitmap.close()
    self.postMessage({ id, blob: null })
  }
}
