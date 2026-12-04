const {
  app,
  BrowserWindow,
  desktopCapturer,
  screen,
  session,
  ipcMain,
  clipboard,
  ClipboardItem,
  nativeImage,
  dialog,
  globalShortcut,
  Menu,
  protocol,
  net,
} = require('electron')
const { pathToFileURL } = require('node:url')
const path = require('node:path')
const fs = require('node:fs')
const { InputBridge } = require('./input.cjs')
const { validateCanvasPng } = require('./png-validation.cjs')
const input = new InputBridge()
let controlledSource = null,
  selectedSource = null,
  captureGeneration = 0,
  controlGeneration = 0
let main,
  overlay,
  overlayReady,
  cropDisplayId,
  frozenCropImage,
  monitorSources,
  selectedId,
  prefs = {}
let editorCaptureReady = false,
  pendingCrop = null
let sourceListGeneration = 0,
  windowOffer = null
const windowOfferMs = 10000
let saveToken = 0,
  saveDialogOpen = false,
  pendingSave = null
const testing = process.argv.includes('--test')
const { loadOrigin } = require('./runtime-config.cjs')
const APP_ORIGIN = loadOrigin()
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'live-canvas',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
])
if (testing)
  app.setPath('userData', path.join(app.getPath('temp'), 'live-canvas-package-test-profile'))
app.setAppUserModelId('com.griffinbrown.livecanvas')
if (app.isPackaged && !testing) {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    process.exit(0)
  }
  app.on('second-instance', () => {
    if (main) {
      if (main.isMinimized()) main.restore()
      main.show()
      main.focus()
    }
  })
}
const prefsPath = () => path.join(app.getPath('userData'), 'preferences.json')
function savePrefs() {
  fs.writeFileSync(prefsPath(), JSON.stringify(prefs))
}
function moveTo(id) {
  const display = screen.getAllDisplays().find((d) => d.id === Number(id))
  if (!display) throw Error('That display is no longer connected.')
  const b = display.workArea
  const full = main.isFullScreen()
  if (full) main.setFullScreen(false)
  main.unmaximize()
  main.setBounds({
    x: b.x + 24,
    y: b.y + 24,
    width: Math.max(600, b.width - 48),
    height: Math.max(480, b.height - 48),
  })
  main.maximize()
  if (full) main.setFullScreen(true)
  prefs.displayId = display.id
  savePrefs()
}
function prepareCropWindow() {
  if (overlay) return overlayReady
  const win = new BrowserWindow({
    ...screen.getPrimaryDisplay().bounds,
    frame: false,
    transparent: true,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'crop-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  overlay = win
  win.setMenu(null)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('render-process-gone', () => win.destroy())
  win.on('closed', () => {
    overlay = undefined
    overlayReady = undefined
    cropDisplayId = undefined
    frozenCropImage = undefined
  })
  overlayReady = win.loadFile(path.join(__dirname, 'crop.html')).catch((error) => {
    if (!win.isDestroyed()) win.destroy()
    throw error
  })
  return overlayReady
}
function getMonitorSources() {
  if (monitorSources) return monitorSources
  const request = desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: 0, height: 0 },
  })
  monitorSources = request
  void request.catch(() => {
    if (monitorSources === request) monitorSources = undefined
  })
  return request
}
async function findMonitorSource(matches) {
  let request, sources
  do {
    request = getMonitorSources()
    sources = await request
  } while (request !== monitorSources)
  return sources.find(matches)
}
async function captureMonitorImage(display) {
  const list = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: {
      width: Math.round(display.size.width * display.scaleFactor),
      height: Math.round(display.size.height * display.scaleFactor),
    },
  })
  const picture = list.find((item) => item.display_id === String(display.id))?.thumbnail
  if (!picture || picture.isEmpty()) throw Error('Could not take a screenshot of this monitor.')
  return picture
}
function hasFineDetail(pixels, width) {
  // PNG compresses flat areas and smooth gradients quickly. Sample horizontally adjacent
  // pixels to identify photos, video, and other screen content with fine detail.
  const pixelCount = pixels.length / 4
  // An odd step avoids repeatedly sampling the same columns on even-width displays.
  const step = Math.floor(pixelCount / 2048) | 1
  let detailed = 0
  let samples = 0
  for (let pixel = 1; pixel < pixelCount; pixel += step) {
    if (pixel % width === 0) continue
    const i = pixel * 4
    const difference =
      Math.abs(pixels[i] - pixels[i - 4]) +
      Math.abs(pixels[i + 1] - pixels[i - 3]) +
      Math.abs(pixels[i + 2] - pixels[i - 2])
    if (difference > 48) detailed++
    samples++
  }
  return detailed * 6 > samples
}
function bitmapImage(picture, minArea) {
  if (process.platform !== 'win32') return null
  const { width, height } = picture.getSize(1)
  const area = width * height
  if (area < minArea || area > 8_500_000) return null
  let pixels
  try {
    pixels = picture.toBitmap()
  } catch {
    return null
  }
  if (pixels.length !== area * 4 || !hasFineDetail(pixels, width)) return null
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] !== 255) return null
  }
  // Windows supplies top-down BGRA pixels. Chromium can load opaque pixels directly as a BMP.
  const header = Buffer.alloc(54)
  header.write('BM')
  header.writeUInt32LE(header.length + pixels.length, 2)
  header.writeUInt32LE(header.length, 10)
  header.writeUInt32LE(40, 14)
  header.writeInt32LE(width, 18)
  header.writeInt32LE(-height, 22)
  header.writeUInt16LE(1, 26)
  header.writeUInt16LE(32, 28)
  return [header, pixels]
}
async function cropScreen(usePointer = false, freeze = false) {
  if (cropDisplayId !== undefined) return
  const display = usePointer
    ? screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    : screen.getAllDisplays().find((d) => String(d.id) === selectedSource?.display_id) ||
      screen.getPrimaryDisplay()
  cropDisplayId = display.id
  try {
    // Frozen snips use the screenshot taken before the picker covers the monitor.
    if (!freeze) getMonitorSources()
    const [, picture] = await Promise.all([
      prepareCropWindow(),
      freeze ? captureMonitorImage(display) : null,
    ])
    if (!overlay || cropDisplayId !== display.id) return
    const bounds = overlay.getBounds()
    if (Object.keys(bounds).some((key) => bounds[key] !== display.bounds[key]))
      overlay.setBounds(display.bounds)
    frozenCropImage = picture
    overlay.webContents.send(
      'crop-picture',
      picture ? (bitmapImage(picture, 1_000_000) ?? picture.toDataURL()) : null,
    )
    overlay.show()
  } catch (error) {
    cropDisplayId = undefined
    frozenCropImage = undefined
    throw error
  }
}
function dismissCrop() {
  if (frozenCropImage) overlay.webContents.send('crop-picture', null)
  cropDisplayId = undefined
  frozenCropImage = undefined
  overlay.hide()
}
function cropFrozenImage(picture, rect) {
  const { width, height } = picture.getSize()
  const x = Math.min(width - 1, Math.round(rect.x * width))
  const y = Math.min(height - 1, Math.round(rect.y * height))
  const right = Math.min(width, Math.max(x + 1, Math.round((rect.x + rect.w) * width)))
  const bottom = Math.min(height, Math.max(y + 1, Math.round((rect.y + rect.h) * height)))
  const crop = picture.crop({ x, y, width: right - x, height: bottom - y })
  const bitmap = bitmapImage(crop, 250_000)
  if (bitmap) return bitmap
  const png = crop.toPNG()
  return png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength)
}
function focusEditor() {
  if (main.isMinimized()) main.restore()
  if (!main.isVisible()) main.show()
  else if (!main.isFocused()) main.focus()
}
function publishCrop(generation, channel, data) {
  if (main.isDestroyed() || generation !== captureGeneration) return
  if (!editorCaptureReady) {
    pendingCrop = { generation, channel, data }
    return
  }
  if (!main.isVisible()) focusEditor()
  main.webContents.send(channel, data)
}
async function selectCaptureSource(source, generation) {
  if (generation !== captureGeneration) return false
  controlGeneration++
  controlledSource = null
  await input.release()
  if (generation !== captureGeneration) return false
  selectedId = source.id
  selectedSource = source
  return true
}
function clearWindowOffer() {
  windowOffer = null
  return ++sourceListGeneration
}
function offerWindows(sources, generation) {
  const windows = new Map()
  for (const source of sources) {
    const handle = /^window:([1-9]\d*):\d+$/.exec(source.id)?.[1]
    if (handle) windows.set(source.id, { handle, source })
    if (windows.size === 256) break
  }
  if (windows.size) {
    const handles = [...windows.values()].map(({ handle }) => handle)
    const offer = {
      generation,
      windows,
      expires: performance.now() + windowOfferMs,
      identity: null,
    }
    windowOffer = offer
    void input.describeWindows(handles).then(
      (identity) => {
        offer.identity = identity
      },
      () => {},
    )
  }
}
async function resolveWindowSelection(id, generation) {
  let offered
  if (generation !== undefined) {
    const snapshot = windowOffer
    offered = snapshot?.generation === generation ? snapshot.windows.get(id) : null
    if (!offered) throw Error('Choose a window from the current source list.')
    clearWindowOffer()
    const listed = snapshot.identity?.get(offered.handle)
    if (listed?.title === offered.source.name && performance.now() < snapshot.expires) {
      const checked = await input.describeWindows([offered.handle]).catch(() => null)
      if (checked) {
        const current = checked.get(offered.handle)
        if (!current) throw Error('The selected window is no longer available.')
        if (current.owner !== listed.owner || current.title !== listed.title)
          throw Error('The selected window changed. Open the source list again.')
        return offered.source
      }
    }
  }
  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: 0, height: 0 },
  })
  const fresh = sources.find((item) => item.id === id)
  if (fresh && offered && fresh.name !== offered.source.name)
    throw Error('The selected window changed. Open the source list again.')
  return fresh
}
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const pngReuseBudget = 8_000_000
const maxClipboardPngs = 4
let validatedPng = null
let pngValidationGeneration = 0
const cachedClipboardImages = new Map()
let cachedClipboardBytes = 0
let clipboardImageRevision = 0
let preparedClipboardImage = null

function clearCachedClipboardImages() {
  cachedClipboardImages.clear()
  cachedClipboardBytes = 0
  preparedClipboardImage = null
}

function rememberClipboardImage(revision, item, bytes) {
  cachedClipboardImages.set(revision, { item, bytes })
  cachedClipboardBytes += bytes
  while (cachedClipboardImages.size > maxClipboardPngs || cachedClipboardBytes > pngReuseBudget) {
    const oldest = cachedClipboardImages.keys().next().value
    cachedClipboardBytes -= cachedClipboardImages.get(oldest).bytes
    cachedClipboardImages.delete(oldest)
  }
  if (
    preparedClipboardImage &&
    preparedClipboardImage.png.length + cachedClipboardBytes > pngReuseBudget
  )
    preparedClipboardImage = null
}

async function pngFrom(data, { streamLargeRgb = false, remember = true } = {}) {
  if (!(data instanceof ArrayBuffer) || data.byteLength > 75_000_000)
    throw Error('Invalid or oversized image.')
  const png = Buffer.from(data)
  if (!png.subarray(0, pngSignature.length).equals(pngSignature)) throw Error('Invalid PNG image.')
  if (!validatedPng?.equals(png)) {
    const generation = pngValidationGeneration
    const streamed = streamLargeRgb && (await validateCanvasPng(png))
    if (!streamed && nativeImage.createFromBuffer(png).isEmpty()) throw Error('The image is empty.')
    if (remember && generation === pngValidationGeneration)
      validatedPng = png.length <= pngReuseBudget ? png : null
  }
  return png
}
app.whenReady().then(async () => {
  const invalidateMonitorSources = () => {
    monitorSources = undefined
  }
  screen.on('display-added', invalidateMonitorSources)
  screen.on('display-removed', invalidateMonitorSources)
  screen.on('display-metrics-changed', invalidateMonitorSources)
  protocol.handle('live-canvas', (request) => {
    const url = new URL(request.url)
    if (url.hostname !== new URL(APP_ORIGIN).hostname || request.method !== 'GET')
      return new Response('Not found', { status: 404 })
    const root = path.join(__dirname, '../dist')
    let file
    try {
      file = path.resolve(
        root,
        '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname),
      )
    } catch {
      return new Response('Invalid path', { status: 400 })
    }
    const relative = path.relative(root, file)
    if (relative.startsWith('..') || path.isAbsolute(relative))
      return new Response('Not found', { status: 404 })
    return net.fetch(pathToFileURL(file).toString())
  })
  try {
    prefs = JSON.parse(fs.readFileSync(prefsPath(), 'utf8'))
  } catch {}
  main = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 600,
    minHeight: 420,
    frame: false,
    show: false,
    backgroundColor: '#ffffff',
    title: 'Live Canvas',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  })
  main.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  main.webContents.on('will-navigate', (e) => e.preventDefault())
  main.once('closed', () => {
    pendingSave = null
    overlay?.destroy()
  })
  const handle = (name, fn) =>
    ipcMain.handle(name, (event, ...args) => {
      if (event.sender !== main.webContents || event.senderFrame !== main.webContents.mainFrame)
        throw Error('Unsupported sender')
      return fn(...args)
    })
  handle('capture-ready', () => {
    editorCaptureReady = true
    if (pendingCrop) {
      const { generation, channel, data } = pendingCrop
      pendingCrop = null
      publishCrop(generation, channel, data)
    }
  })
  handle('sources', async (includePreviews) => {
    const previews = includePreviews === true
    const generation = previews ? null : clearWindowOffer()
    if (!previews && process.platform === 'win32') void input.start().catch(() => {})
    const options = (
      await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: previews ? { width: 320, height: 180 } : { width: 0, height: 0 },
      })
    ).filter((s) => !s.name.includes('Live Canvas') && !s.name.includes('Select capture area'))
    if (generation === sourceListGeneration && process.platform === 'win32')
      offerWindows(options, generation)
    const offered = windowOffer?.generation === generation ? windowOffer.windows : null
    return options.map((s) => ({
      id: s.id,
      name: s.name,
      displayId: s.display_id,
      thumbnail: previews && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : undefined,
      offer: offered?.has(s.id) ? generation : undefined,
    }))
  })
  handle('select-source', async (id, offer) => {
    const type = typeof id === 'string' && id.split(':', 1)[0]
    if (type !== 'screen' && type !== 'window') throw Error('Source is no longer available.')
    const generation = ++captureGeneration
    const source =
      type === 'screen'
        ? await findMonitorSource((item) => item.id === id)
        : await resolveWindowSelection(id, offer)
    if (!source) throw Error('Source is no longer available.')
    if (!(await selectCaptureSource(source, generation))) throw Error('Capture selection changed.')
  })
  handle('set-control', async (id) => {
    const generation = ++controlGeneration
    controlledSource = null
    await input.release()
    if (!id) return
    if (id !== selectedId) throw Error('Select a live source before using pointer control.')
    const source = selectedSource
    if (!source) throw Error('The captured source is no longer available.')
    await input.start()
    if (generation === controlGeneration) controlledSource = source
  })
  handle('pointer-input', async (event) => {
    if (!controlledSource) return
    const allowed = ['move', 'down', 'up', 'wheel', 'leave', 'keyDown', 'keyUp', 'release']
    if (!event || !allowed.includes(event.kind)) throw Error('Unsupported pointer action.')
    if (event.kind === 'release') return input.release()
    if (![event.x, event.y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1))
      throw Error('Pointer is outside the captured source.')
    const button = Number(event.button) || 0,
      buttons = Number(event.buttons) || 0,
      modifiers = Number(event.modifiers) || 0
    if (
      ![0, 1, 2].includes(button) ||
      !Number.isInteger(buttons) ||
      buttons < 0 ||
      buttons > 7 ||
      !Number.isInteger(modifiers) ||
      modifiers < 0 ||
      modifiers > 15
    )
      throw Error('Invalid pointer state.')
    let handle = 0,
      x = event.x,
      y = event.y
    if (controlledSource.id.startsWith('screen:')) {
      const display = screen
        .getAllDisplays()
        .find((d) => String(d.id) === controlledSource.display_id)
      if (!display) {
        controlledSource = null
        await input.release()
        throw Error('The source monitor was disconnected.')
      }
      const point = screen.dipToScreenPoint({
        x: Math.round(display.bounds.x + x * (display.bounds.width - 1)),
        y: Math.round(display.bounds.y + y * (display.bounds.height - 1)),
      })
      x = point.x
      y = point.y
    } else if (controlledSource.id.startsWith('window:'))
      handle = Number(controlledSource.id.split(':')[1])
    else throw Error('This source does not support pointer control.')
    if (!Number.isSafeInteger(handle)) throw Error('Invalid source window.')
    const excluded = main.getNativeWindowHandle().readBigUInt64LE().toString()
    const dx = Math.round(Math.max(-1200, Math.min(1200, Number(event.dx) || 0))),
      dy = Math.round(Math.max(-1200, Math.min(1200, Number(event.dy) || 0)))
    const key = Math.round(Math.max(0, Math.min(255, Number(event.keyCode) || 0)))
    const text =
      typeof event.text === 'string' && event.text.length <= 2
        ? Buffer.from(event.text).toString('base64')
        : ''
    await input.send([
      event.kind,
      handle,
      excluded,
      x,
      y,
      button,
      buttons,
      dx,
      dy,
      modifiers,
      key,
      text,
    ])
  })
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const source = request.frame === main.webContents.mainFrame ? selectedSource : null
    callback(source ? { video: source } : {})
  })
  handle('displays', () =>
    screen.getAllDisplays().map((d) => ({
      id: d.id,
      label: d.label || `Display ${d.id}`,
      current: screen.getDisplayMatching(main.getBounds()).id === d.id,
    })),
  )
  handle('move-to', moveTo)
  handle('window-state', () => ({ fullscreen: main.isFullScreen() }))
  handle('window-action', (action) => {
    if (action === 'minimize') main.minimize()
    else if (action === 'close') main.close()
    else if (action === 'fullscreen') main.setFullScreen(!main.isFullScreen())
  })
  const fullScreenChanged = (fullscreen) => {
    prefs.fullscreen = fullscreen
    if (!testing) savePrefs()
    main.webContents.send('window-state', { fullscreen })
  }
  main.on('enter-full-screen', () => fullScreenChanged(true))
  main.on('leave-full-screen', () => fullScreenChanged(false))
  handle('crop-screen', cropScreen)
  handle('snip-screen', () => cropScreen(false, true))
  let validatingPreparation = false
  const fitsPreparationBudget = (bytes) => bytes + cachedClipboardBytes <= pngReuseBudget
  handle('prepare-copy-image', async (data) => {
    if (
      validatingPreparation ||
      !(data instanceof ArrayBuffer) ||
      !fitsPreparationBudget(data.byteLength)
    )
      return 0
    validatingPreparation = true
    const generation = pngValidationGeneration
    try {
      const png = await pngFrom(data, { streamLargeRgb: true, remember: false })
      if (
        generation !== pngValidationGeneration ||
        main.isDestroyed() ||
        !fitsPreparationBudget(png.length)
      )
        return 0
      const revision = ++clipboardImageRevision
      preparedClipboardImage = { revision, png }
      return revision
    } finally {
      validatingPreparation = false
    }
  })
  handle('copy-image', async (data) => {
    let prepared
    if (typeof data === 'number') {
      const cached = cachedClipboardImages.get(data)
      if (cached) {
        await clipboard.write([cached.item])
        if (cachedClipboardImages.get(data) === cached) {
          cachedClipboardImages.delete(data)
          cachedClipboardImages.set(data, cached)
        }
        return data
      }
      if (preparedClipboardImage?.revision !== data) return 0
      prepared = preparedClipboardImage
    }

    const generation = pngValidationGeneration
    const png = prepared?.png ?? (await pngFrom(data, { streamLargeRgb: true }))
    if (generation !== pngValidationGeneration || main.isDestroyed())
      throw Error('The canvas changed before copying.')
    const item = new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })
    await clipboard.write([item])
    if (generation !== pngValidationGeneration) return 0
    if (png.length > pngReuseBudget) {
      clearCachedClipboardImages()
      return 0
    }
    const revision = prepared?.revision ?? ++clipboardImageRevision
    if (prepared) {
      if (preparedClipboardImage === prepared) preparedClipboardImage = null
      validatedPng = png
    }
    if (!cachedClipboardImages.has(revision)) rememberClipboardImage(revision, item, png.length)
    return revision
  })
  handle('clipboard-image', async () => {
    for (const item of await clipboard.read()) {
      if (item.types.includes('image/png')) {
        const blob = await item.getType('image/png')
        return blob.size ? blob.arrayBuffer() : null
      }
    }
    return null
  })
  handle('begin-save', () => {
    if (saveDialogOpen || pendingSave?.submitted) throw Error('A save is already in progress.')
    const request = { token: ++saveToken, outcome: null, submitted: false }
    pendingSave = request
    saveDialogOpen = true
    request.selection = Promise.resolve()
      .then(() =>
        dialog.showSaveDialog(main, {
          defaultPath: path.join(
            app.getPath('pictures'),
            `Live Canvas ${new Date().toISOString().replace(/[:.]/g, '-')}.png`,
          ),
          filters: [{ name: 'PNG image', extensions: ['png'] }],
        }),
      )
      .then(
        ({ canceled, filePath }) => ({ filePath: canceled ? null : filePath }),
        (error) => ({ error }),
      )
      .then((outcome) => {
        request.outcome = outcome
        saveDialogOpen = false
        return outcome
      })
    return request.token
  })
  handle('save-image', async (token, data) => {
    const request = pendingSave
    if (!request || request.submitted || token !== request.token)
      throw Error('Choose a save location before saving the image.')
    request.submitted = true
    try {
      let png, validationError
      // Validate the frame while the chooser is open. The file is touched only after approval.
      if (data !== null && (!request.outcome || request.outcome.filePath)) {
        try {
          png = await pngFrom(data)
        } catch (error) {
          validationError = error
        }
      }
      const outcome = await request.selection
      if (pendingSave !== request) return null
      if (outcome.error) throw outcome.error
      if (!outcome.filePath) return null
      if (validationError) throw validationError
      if (png) await fs.promises.writeFile(outcome.filePath, png)
      return { name: path.basename(outcome.filePath) }
    } finally {
      if (pendingSave === request) pendingSave = null
    }
  })
  const isCropSender = (e) =>
    cropDisplayId !== undefined &&
    e.sender === overlay?.webContents &&
    e.senderFrame === overlay.webContents.mainFrame &&
    overlay.isVisible()
  ipcMain.on('crop-cancel', (e) => {
    if (isCropSender(e)) dismissCrop()
  })
  ipcMain.on('crop-commit', async (e, rect) => {
    if (!isCropSender(e)) return
    if (
      !rect ||
      !['x', 'y', 'w', 'h'].every((k) => Number.isFinite(rect[k])) ||
      rect.x < 0 ||
      rect.y < 0 ||
      rect.w <= 0 ||
      rect.h <= 0 ||
      rect.x + rect.w > 1.001 ||
      rect.y + rect.h > 1.001
    )
      return
    const displayId = cropDisplayId
    const picture = frozenCropImage
    const generation = ++captureGeneration
    dismissCrop()
    if (editorCaptureReady) focusEditor()
    try {
      if (picture) {
        publishCrop(generation, 'capture', { still: cropFrozenImage(picture, rect) })
        return
      }
      const source = await findMonitorSource((item) => item.display_id === String(displayId))
      if (!source) throw Error('Could not capture this monitor.')
      if (main.isDestroyed()) return
      const reuseStream = selectedSource === source
      if (await selectCaptureSource(source, generation))
        publishCrop(generation, 'capture', { sourceId: source.id, crop: rect, reuseStream })
    } catch (error) {
      publishCrop(generation, 'command', { error: error.message })
    }
  })
  const openRegionPicker = (usePointer, freeze = false) =>
    cropScreen(usePointer, freeze).catch((error) => {
      if (!main.isDestroyed()) main.webContents.send('command', { error: error.message })
    })
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'Canvas',
        submenu: [
          {
            label: 'Capture screen region',
            accelerator: 'CommandOrControl+Alt+S',
            click: () => openRegionPicker(false),
          },
          { label: 'Snip frozen region', click: () => openRegionPicker(false, true) },
          {
            label: 'Paste screenshot',
            accelerator: 'CommandOrControl+Shift+V',
            click: () => main.webContents.send('command', 'paste'),
          },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      { label: 'View', submenu: [{ role: 'togglefullscreen' }, { role: 'toggleDevTools' }] },
    ]),
  )
  main.setMenuBarVisibility(false)
  main.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) {
      editorCaptureReady = false
      clearWindowOffer()
      pngValidationGeneration++
      validatedPng = null
      clearCachedClipboardImages()
      pendingSave = null
    }
  })
  main.webContents.on('render-process-gone', () => {
    editorCaptureReady = false
    pendingCrop = null
    clearWindowOffer()
    pngValidationGeneration++
    validatedPng = null
    clearCachedClipboardImages()
    captureGeneration++
    pendingSave = null
    controlGeneration++
    controlledSource = null
    void input.release().catch(() => {})
  })
  const loadingMain = main.loadURL(
    !app.isPackaged && process.env.LIVE_CANVAS_DEV ? process.env.LIVE_CANVAS_DEV : APP_ORIGIN,
  )
  // Load the simple, hidden picker alongside the editor so the first shortcut can reuse it.
  void prepareCropWindow().catch(() => {})
  const registered =
    !testing && globalShortcut.register('CommandOrControl+Alt+S', () => openRegionPicker(true))
  if (!testing) {
    const freezeRegion = () => openRegionPicker(true, true)
    globalShortcut.register('CommandOrControl+Alt+Shift+S', freezeRegion)
    if (process.platform === 'win32') globalShortcut.register('Super+Shift+S', freezeRegion)
  }
  await loadingMain
  if (!testing) {
    const display =
      screen.getAllDisplays().find((d) => d.id === prefs.displayId) ||
      screen.getAllDisplays().find((d) => /huion|kamvas|kanvas/i.test(d.label))
    if (display) moveTo(display.id)
    if (prefs.fullscreen !== false) main.setFullScreen(true)
    if (cropDisplayId === undefined) main.show()
    else main.showInactive()
    if (!registered)
      setTimeout(
        () =>
          main.webContents.send('command', {
            error: 'The capture shortcut is in use. Use the Capture region button.',
          }),
        1500,
      )
    console.log(
      `Live Canvas opened on ${screen.getDisplayMatching(main.getBounds()).label || 'selected display'}. Capture shortcut: ${registered ? 'ready' : 'unavailable'}.`,
    )
  }
})
app.on('window-all-closed', () => app.quit())
app.on('will-quit', () => globalShortcut.unregisterAll())
app.on('before-quit', () => {
  controlledSource = null
  input.close()
})
