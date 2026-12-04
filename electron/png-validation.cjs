const { crc32, createInflate } = require('node:zlib')

// Chromium's opaque canvas encoder produces non-interlaced, 8-bit RGB scanlines.
// Other PNG variants retain the normal Electron image-decoding path.
function readCanvasRows(png) {
  if (
    png.length < 33 ||
    png.readUInt32BE(8) !== 13 ||
    png.toString('latin1', 12, 16) !== 'IHDR' ||
    png[24] !== 8 ||
    png[25] !== 2 ||
    png[26] !== 0 ||
    png[27] !== 0 ||
    png[28] !== 0
  )
    return null

  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width > 8192 || height > 8192 || width * height < 2_000_000 || width * height > 8_500_000)
    return null
  if (crc32(png.subarray(12, 29)) !== png.readUInt32BE(29)) throw Error('Invalid PNG image.')

  const chunks = []
  for (let offset = 33; offset + 12 <= png.length;) {
    const size = png.readUInt32BE(offset)
    const type = png.toString('latin1', offset + 4, offset + 8)
    if (type !== 'IDAT' && type !== 'IEND') return null
    const end = offset + 8 + size
    if (end + 4 > png.length || crc32(png.subarray(offset + 4, end)) !== png.readUInt32BE(end))
      throw Error('Invalid PNG image.')
    if (type === 'IEND') {
      if (size !== 0 || end + 4 !== png.length || !chunks.length) throw Error('Invalid PNG image.')
      return { stride: 3 * width + 1, height, compressed: Buffer.concat(chunks) }
    }
    if (chunks.length === 8192) return null
    chunks.push(png.subarray(offset + 8, end))
    offset = end + 4
  }
  throw Error('Invalid PNG image.')
}

async function validateCanvasPng(png) {
  const rows = readCanvasRows(png)
  if (!rows) return false

  // Inflate on libuv's worker pool. An RGB row needs only a legal filter byte
  // and its full complement of bytes, so validation never allocates a bitmap.
  const expected = rows.stride * rows.height
  await new Promise((resolve, reject) => {
    const stream = createInflate({ chunkSize: 1024 * 1024 })
    let bytes = 0
    let nextFilter = 0
    stream.on('data', (part) => {
      const end = bytes + part.length
      if (end > expected) {
        stream.destroy(Error('Invalid PNG image.'))
        return
      }
      for (; nextFilter < end; nextFilter += rows.stride) {
        if (part[nextFilter - bytes] > 4) {
          stream.destroy(Error('Invalid PNG image.'))
          return
        }
      }
      bytes = end
    })
    stream.once('error', () => reject(Error('Invalid PNG image.')))
    stream.once('end', () => {
      if (bytes !== expected || stream.bytesWritten !== rows.compressed.length)
        reject(Error('Invalid PNG image.'))
      else resolve()
    })
    stream.end(rows.compressed)
  })
  return true
}

module.exports = { validateCanvasPng }
