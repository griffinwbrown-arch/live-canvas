import { _electron as electron } from 'playwright'
import { createServer } from 'vite'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { findEditorWindow } from '../scripts/editor-window.mjs'
const server = await createServer({ server: { port: 18433 } })
await server.listen()
const app = await electron.launch({
  args: ['.', '--test'],
  env: { ...process.env, LIVE_CANVAS_DEV: 'http://127.0.0.1:18433' },
})
async function waitForPicker(visible) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = await app.evaluate(({ BrowserWindow, screen }) => {
      const picker = BrowserWindow.getAllWindows().find(
        (win) => win.getTitle() === 'Select capture area',
      )
      return (
        picker && {
          id: picker.id,
          visible: picker.isVisible(),
          bounds: picker.getBounds(),
          target: screen.getPrimaryDisplay().bounds,
        }
      )
    })
    if (state?.visible === visible) return state
    await delay(20)
  }
  throw new Error(`Region picker did not become ${visible ? 'visible' : 'hidden'}`)
}

try {
  const page = await findEditorWindow(app)
  page.setDefaultTimeout(20000)
  await page.waitForSelector('.tl-canvas')
  await app.evaluate(({ BrowserWindow, desktopCapturer, nativeImage, screen }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.getTitle() === 'Live Canvas')
      .showInactive()
    const original = desktopCapturer.getSources.bind(desktopCapturer)
    globalThis.captureLookups = []
    desktopCapturer.getSources = (options) => {
      globalThis.captureLookups.push(options)
      if (options.thumbnailSize.width) {
        const width = 1280
        const height = 960
        const pixels = Buffer.alloc(width * height * 4)
        for (let i = 0; i < pixels.length; i += 4) {
          const column = (i / 4) % width
          const left = column < width / 2
          const stripe = i / 4 >= width * 640 && column % 2 === 0
          pixels[i] = stripe ? 120 : 64
          pixels[i + 1] = stripe ? 20 : left ? 40 : 200
          pixels[i + 2] = stripe ? 212 : 16
          pixels[i + 3] = 255
        }
        return Promise.resolve([
          {
            display_id: String(screen.getPrimaryDisplay().id),
            thumbnail: nativeImage.createFromBitmap(pixels, { width, height }),
          },
        ])
      }
      return original(options)
    }
  })
  await page.evaluate(() => {
    const media = navigator.mediaDevices
    const getDisplayMedia = media.getDisplayMedia.bind(media)
    window.displayRequests = 0
    media.getDisplayMedia = (options) => {
      window.displayRequests++
      return getDisplayMedia(options)
    }
    window.desktop.onCapture((data) => {
      window.lastCapture = data
    })
  })
  const initialPicker = await waitForPicker(false)
  await page.getByRole('button', { name: 'Source options' }).click()
  await page.getByRole('button', { name: /^Capture region/ }).click()
  const openedPicker = await waitForPicker(true)
  assert.equal(initialPicker.id, openedPicker.id, 'The first request reuses the preloaded picker')
  assert.deepEqual(openedPicker.bounds, openedPicker.target)
  const lookups = await app.evaluate(() => globalThis.captureLookups)
  assert.deepEqual(lookups, [{ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }])
  const crop = app.windows().find((win) => win.url().endsWith('/crop.html'))
  assert.ok(crop)
  await crop.getByText('Drag to send a live crop').waitFor()
  assert.equal(await crop.locator('#picture').isVisible(), false)
  const size = await crop.evaluate(() => ({ w: innerWidth, h: innerHeight }))
  await crop.mouse.move(size.w * 0.2, size.h * 0.2)
  await crop.mouse.down()
  await crop.mouse.move(size.w * 0.3, size.h * 0.3)
  await crop.keyboard.press('Escape')
  await crop.mouse.up()
  await waitForPicker(false)
  assert.equal(await crop.locator('#rect').isVisible(), false)
  assert.equal(await page.locator('.mode-button').innerText(), 'Canvas')
  assert.equal(await page.evaluate(() => window.displayRequests), 0)
  await page.getByRole('button', { name: 'Source options' }).click()
  await page.getByRole('button', { name: /^Capture region/ }).click()
  const reopenedPicker = await waitForPicker(true)
  assert.equal(reopenedPicker.id, initialPicker.id)
  await crop.mouse.move(size.w * 0.2, size.h * 0.2)
  await crop.mouse.down()
  await crop.mouse.move(size.w * 0.6, size.h * 0.6, { steps: 8 })
  await crop.mouse.up()
  await page.waitForFunction(() => window.lastCapture)
  const capture = await page.evaluate(() => window.lastCapture)
  assert.ok(Math.abs(capture.crop.w - 0.4) < 0.01 && Math.abs(capture.crop.h - 0.4) < 0.01)
  await page.locator('.mode-button.live').waitFor()
  assert.equal(await page.evaluate(() => window.displayRequests), 1)
  assert.equal(await app.evaluate(() => globalThis.captureLookups.length), 1)
  const firstVideo = await page.locator('.picture video').elementHandle()
  assert.ok(firstVideo)
  await page.getByRole('button', { name: 'Freeze', exact: true }).click()
  assert.ok(await firstVideo.evaluate((video) => video.paused && video.srcObject.active))
  await page.evaluate(() => window.desktop.cropScreen())
  await waitForPicker(true)
  await crop.mouse.move(size.w * 0.3, size.h * 0.2)
  await crop.mouse.down()
  await crop.mouse.move(size.w * 0.7, size.h * 0.6)
  await crop.mouse.up()
  await page.waitForFunction(() => window.lastCapture.crop.x > 0.29)
  await page.locator('.mode-button.live').waitFor()
  assert.ok(await firstVideo.evaluate((video) => video.isConnected && !video.paused))
  assert.equal(await page.evaluate(() => window.displayRequests), 1)
  await app.evaluate(({ screen }) => {
    screen.emit('display-metrics-changed', {}, screen.getPrimaryDisplay(), ['bounds'])
  })
  await page.evaluate(() => window.desktop.cropScreen())
  await waitForPicker(true)
  assert.equal(await app.evaluate(() => globalThis.captureLookups.length), 2)
  await crop.mouse.move(size.w * 0.4, size.h * 0.2)
  await crop.mouse.down()
  await crop.mouse.move(size.w * 0.8, size.h * 0.6)
  await crop.mouse.up()
  await page.waitForFunction(() => window.displayRequests === 2)
  await page.waitForFunction((video) => !video.isConnected, firstVideo)
  await page.waitForSelector('.mode-button.live')
  await page.getByRole('button', { name: 'Source options' }).click()
  await page.getByRole('button', { name: /^Snip frozen region/ }).click()
  await waitForPicker(true)
  await crop.getByText('Drag to freeze a region').waitFor()
  await crop.waitForFunction(() => document.querySelector('#picture').naturalWidth === 1280)
  const preview = await crop.locator('#picture').evaluate(async (image) => {
    await image.decode()
    const check = document.createElement('canvas')
    check.width = 1
    check.height = 2
    const context = check.getContext('2d')
    context.drawImage(image, 256, 192, 1, 1, 0, 0, 1, 1)
    context.drawImage(image, 256, 768, 1, 1, 0, 1, 1, 1)
    return {
      bitmap: image.src.startsWith('blob:'),
      pixels: [...context.getImageData(0, 0, 1, 2).data],
    }
  })
  assert.equal(preview.bitmap, process.platform === 'win32')
  assert.deepEqual(preview.pixels, [16, 40, 64, 255, 212, 20, 120, 255])
  await crop.mouse.move(size.w * 0.2, size.h * 0.2)
  await crop.mouse.down()
  await crop.mouse.move(size.w * 0.45, size.h * 0.45)
  await crop.mouse.up()
  await page.waitForSelector('.mode-button.frozen')
  await crop.waitForFunction(() => !document.querySelector('#picture').hasAttribute('src'))
  const still = await page.locator('.picture img').evaluate((image) => {
    const check = document.createElement('canvas')
    check.width = check.height = 1
    const ctx = check.getContext('2d')
    ctx.drawImage(image, Math.floor(image.naturalWidth / 2), 0, 1, 1, 0, 0, 1, 1)
    return {
      width: image.naturalWidth,
      height: image.naturalHeight,
      pixel: [...ctx.getImageData(0, 0, 1, 1).data],
    }
  })
  assert.ok(Math.abs(still.width - 320) <= 1 && Math.abs(still.height - 240) <= 1)
  assert.deepEqual(still.pixel, [16, 40, 64, 255])
  assert.equal(await page.evaluate(() => window.lastCapture.still instanceof ArrayBuffer), true)
  assert.equal(await page.evaluate(() => window.displayRequests), 2)
  assert.equal(
    await app.evaluate(
      () => globalThis.captureLookups.filter((options) => options.thumbnailSize.width).length,
    ),
    1,
    'The picker and the frozen crop must share the same screenshot',
  )
  // A larger selection crosses both the plain and detailed rows of the screenshot.
  const previousStill = await page.locator('.picture img').elementHandle()
  await page.evaluate(() => window.desktop.snipScreen())
  await waitForPicker(true)
  await crop.locator('#picture').evaluate((image) => image.decode())
  await crop.evaluate(() => window.crop.commit({ x: 0.25, y: 0.5, w: 0.5, h: 0.46875 }))
  await page.waitForFunction((image) => !image.isConnected, previousStill)
  const detailed = await page.locator('.picture img').evaluate((image) => {
    const check = document.createElement('canvas')
    check.width = 2
    check.height = 2
    const context = check.getContext('2d')
    context.drawImage(image, 0, 0, 2, 1, 0, 0, 2, 1)
    context.drawImage(image, 0, 449, 2, 1, 0, 1, 2, 1)
    return {
      width: image.naturalWidth,
      height: image.naturalHeight,
      pixels: [...context.getImageData(0, 0, 2, 2).data],
      bitmap: Array.isArray(window.lastCapture.still),
    }
  })
  assert.deepEqual(detailed, {
    width: 640,
    height: 450,
    pixels: [16, 40, 64, 255, 16, 40, 64, 255, 212, 20, 120, 255, 16, 40, 64, 255],
    bitmap: process.platform === 'win32',
  })
  assert.equal(await page.evaluate(() => window.displayRequests), 2)
  console.log(
    JSON.stringify({
      passed: true,
      overlayCancel: true,
      overlayCapture: true,
      receivedCrop: capture.crop,
      liveStreamStarted: true,
      reusedMonitorLookup: true,
      invalidatedMonitorLookup: true,
      reusedLiveStream: true,
      frozenRegionUsesOneScreenshot: true,
      detailedFrozenRegion: true,
    }),
  )
} catch (error) {
  console.error('Capture overlay test failed:', error)
  throw error
} finally {
  await app.close()
  await server.close()
}
