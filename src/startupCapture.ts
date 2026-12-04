import { canvasView } from './geometry.mjs'

export const needsTldrawKey = import.meta.env.PROD && !import.meta.env.VITE_TLDRAW_LICENSE_KEY

export type LiveCapture = {
  stream: MediaStream
  video: HTMLVideoElement
  sourceId: string
}

type StartupCapture = {
  request: LiveCaptureSelection
  capture: Promise<LiveCapture>
}

let pending: StartupCapture | null = null
let pendingStill: FrozenRegionImage | null = null
let error: Error | null = null
let disconnect: (() => void) | undefined
let removePreview: (() => void) | undefined

export async function openCaptureStream(
  sourceId = '',
  onVideo?: (video: HTMLVideoElement) => void,
): Promise<LiveCapture> {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 30, max: 30 } },
    audio: false,
  })
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.srcObject = stream
  try {
    onVideo?.(video)
    await video.play()
    return { stream, video, sourceId }
  } catch (reason) {
    stream.getTracks().forEach((track) => track.stop())
    throw reason
  }
}

function displayPreview(video: HTMLVideoElement, crop: CaptureRect) {
  const viewport = document.createElement('div')
  viewport.className = 'startup-picture'
  viewport.setAttribute('role', 'img')
  viewport.setAttribute('aria-label', 'Captured screen background')
  Object.assign(viewport.style, {
    position: 'absolute',
    inset: '0',
    pointerEvents: 'none',
    visibility: 'hidden',
    zIndex: '1',
  })
  const layer = document.createElement('div')
  Object.assign(layer.style, {
    position: 'absolute',
    overflow: 'hidden',
  })
  viewport.append(layer)
  layer.append(video)
  document.body.append(viewport)
  const sizePreview = () => {
    const w = video.videoWidth
    const h = video.videoHeight
    if (!w || !h) return
    const { width, height } = viewport.getBoundingClientRect()
    const { zoom, pointerFrame, pointerCrop } = canvasView(
      w,
      h,
      crop,
      Math.max(1, width),
      Math.max(1, height),
    )
    for (const [key, value] of Object.entries(pointerFrame))
      layer.style.setProperty(key, `${value}px`)
    Object.assign(video.style, {
      display: 'block',
      width: `${w}px`,
      height: `${h}px`,
      transformOrigin: 'top left',
      transform: `translate(${-pointerCrop.x * w * zoom}px, ${-pointerCrop.y * h * zoom}px) scale(${zoom})`,
    })
    viewport.style.visibility = 'visible'
  }
  sizePreview()
  const observer = new ResizeObserver(sizePreview)
  observer.observe(viewport)
  video.addEventListener('loadedmetadata', sizePreview)
  video.addEventListener('resize', sizePreview)
  removePreview = () => {
    observer.disconnect()
    video.removeEventListener('loadedmetadata', sizePreview)
    video.removeEventListener('resize', sizePreview)
    // The editor uses CSS variables on its own picture layer.
    video.removeAttribute('style')
    viewport.remove()
  }
}

export function clearStartupPreview() {
  removePreview?.()
  removePreview = undefined
}

function cancelPendingCapture() {
  const current = pending
  pending = null
  clearStartupPreview()
  if (current)
    void current.capture.then(
      ({ stream }) => stream.getTracks().forEach((track) => track.stop()),
      () => {},
    )
}

export function startStartupCapture() {
  const desktop = window.desktop
  if (!desktop || disconnect) return
  const unlistenCapture = desktop.onCapture((request) => {
    if ('still' in request) {
      cancelPendingCapture()
      pendingStill = request.still
      return
    }
    pendingStill = null
    const previous = pending
    const reuse = request.reuseStream && previous?.request.sourceId === request.sourceId
    if (reuse) clearStartupPreview()
    else cancelPendingCapture()
    const showVideo = (video: HTMLVideoElement) => {
      if (pending === current) displayPreview(video, request.crop)
    }
    const open = () => openCaptureStream(request.sourceId, showVideo)
    const capture = reuse
      ? previous.capture.then((live) => {
          if (!live.stream.active) return open()
          showVideo(live.video)
          return live
        }, open)
      : open()
    const current = { request, capture }
    pending = current
    void capture.catch(() => {
      if (pending === current) clearStartupPreview()
    })
  })
  const unlistenCommand = desktop.onCommand((command) => {
    if (typeof command === 'object') error = new Error(command.error)
  })
  disconnect = () => {
    unlistenCapture()
    unlistenCommand()
    disconnect = undefined
  }
  void desktop.captureReady().catch((reason) => {
    error = reason
  })
}

export function takeStartupCapture() {
  disconnect?.()
  const result = { pending, still: pendingStill, error }
  pending = null
  pendingStill = null
  error = null
  return result
}

export function stopStartupCapture() {
  disconnect?.()
  cancelPendingCapture()
  pendingStill = null
}
