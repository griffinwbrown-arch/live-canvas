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
  await app.evaluate(({ BrowserWindow, desktopCapturer }) => {
    BrowserWindow.getAllWindows()
      .find((win) => win.getTitle() === 'Live Canvas')
      .showInactive()
    const original = desktopCapturer.getSources.bind(desktopCapturer)
    globalThis.captureLookups = []
    desktopCapturer.getSources = (options) => {
      globalThis.captureLookups.push(options)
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
  assert.equal(await crop.locator('img').count(), 0)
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
    }),
  )
} catch (error) {
  console.error('Capture overlay test failed:', error)
  throw error
} finally {
  await app.close()
  await server.close()
}
