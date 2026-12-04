import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import validation from '../electron/png-validation.cjs'

const { validateCanvasPng } = validation
const width = 1920
const height = 1080
const stride = 1 + 3 * width
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function chunk(type, payload = Buffer.alloc(0)) {
  const data = Buffer.alloc(12 + payload.length)
  data.writeUInt32BE(payload.length)
  data.write(type, 4, 'latin1')
  payload.copy(data, 8)
  data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4)
  return data
}

function png(deflated, { depth = 8, color = 2, extra = [], end = true } = {}) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = depth
  header[9] = color
  return Buffer.concat([
    signature,
    chunk('IHDR', header),
    ...extra,
    chunk('IDAT', deflated.subarray(0, 4)),
    chunk('IDAT', deflated.subarray(4)),
    ...(end ? [chunk('IEND')] : []),
  ])
}

const rows = Buffer.alloc(stride * height)
for (let y = 0; y < height; y++) rows[y * stride] = y % 5
const deflated = deflateSync(rows)

test('validates complete RGB rows across multiple IDAT chunks', async () => {
  assert.equal(await validateCanvasPng(png(deflated)), true)
})

test('uses the full decoder for other PNG formats and optional chunks', async () => {
  assert.equal(await validateCanvasPng(png(deflated, { color: 6 })), false)
  assert.equal(await validateCanvasPng(png(deflated, { depth: 16 })), false)
  assert.equal(
    await validateCanvasPng(png(deflated, { extra: [chunk('sRGB', Buffer.from([0]))] })),
    false,
  )
})

test('rejects incomplete streams, data, invalid row filters, and bad CRCs', async () => {
  const invalidFilter = Buffer.from(rows)
  invalidFilter[(height - 1) * stride] = 5
  const badCrc = png(deflated)
  badCrc[badCrc.length - 1] ^= 1
  const cases = [
    png(deflated, { end: false }),
    png(deflated.subarray(0, -3)),
    png(Buffer.concat([deflated, Buffer.from([0])])),
    png(deflateSync(rows.subarray(0, -1))),
    png(deflateSync(Buffer.concat([rows, Buffer.from([0])]))),
    png(deflateSync(invalidFilter)),
    badCrc,
  ]
  for (const image of cases) await assert.rejects(validateCanvasPng(image), /Invalid PNG/)
})
