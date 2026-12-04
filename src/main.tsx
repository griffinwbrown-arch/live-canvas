import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Box,
  Editor,
  Tldraw,
  type TLEventInfo,
  type TLPageId,
  type TLShape,
  type TLTheme,
} from 'tldraw'
import { getAssetUrlsByMetaUrl } from '@tldraw/assets/urls'
import { FULL, canvasView, navigateView, cropFromView, pixelRect } from './geometry.mjs'
import 'tldraw/tldraw.css'
import './style.css'
import { PointerControl } from './PointerControl'
import { useViewGestures, type ViewStep } from './useViewGestures'
import { CanvasChrome } from './CanvasChrome'
import { SelectionOverlay } from './SelectionOverlay'
import { encodeInWorker } from './encodePng'
import { getExportInkShapes, renderExportInk } from './inkExport'
import type { FreehandShape } from './freehandSvg'
import {
  clearStartupPreview,
  needsTldrawKey,
  openCaptureStream,
  takeStartupCapture,
  type LiveCapture,
} from './startupCapture'
const components = {
  Background: () => null,
  PageMenu: null,
  NavigationPanel: null,
  ZoomMenu: null,
  Toolbar: null,
  StylePanel: null,
  MainMenu: null,
  ActionsMenu: null,
  QuickActions: null,
  HelperButtons: null,
}
const camera = { isLocked: true, wheelBehavior: 'none' as const, zoomSteps: [0.125, 1, 8] }
type PngView = {
  pageId: TLPageId
  picture: HTMLCanvasElement | HTMLImageElement | null
  theme: TLTheme
  dark: boolean
  bounds: string
}
type PngSnapshot = PngView & { shapes: TLShape[] }
type StillPng = PngSnapshot & {
  blob: Blob
  overlay: HTMLImageElement | null
}
type RecentPng = PngView & { blob: Blob; ink: FreehandShape[] }
type PendingPng = {
  snapshot: PngSnapshot
  claimed: boolean
  result: Promise<Blob>
}
const stillPngBudget = 8_000_000
const maxRecentPngs = 4
const preparePngDelay = 180
function samePngView(a: PngView, b: PngView) {
  return (
    a.pageId === b.pageId &&
    a.picture === b.picture &&
    a.theme === b.theme &&
    a.dark === b.dark &&
    a.bounds === b.bounds
  )
}

function pngSnapshot(
  editor: Editor,
  picture: HTMLCanvasElement | HTMLImageElement | null,
  { page, source }: ReturnType<typeof canvasView>,
  rect?: CaptureRect,
): PngSnapshot {
  return {
    pageId: editor.getCurrentPageId(),
    shapes: editor.getCurrentPageShapes(),
    picture,
    theme: editor.getCurrentTheme(),
    dark: editor.user.getIsDarkMode(),
    bounds: JSON.stringify([page, source, rect ?? FULL]),
  }
}
// The helper already resolves absolute URLs, including Electron's live-canvas scheme.
const assetUrls = getAssetUrlsByMetaUrl((url) => url)
const loadImage = (src: string) =>
  new Promise<HTMLImageElement>((resolve, reject) => {
    const i = new Image()
    i.onload = () => resolve(i)
    i.onerror = reject
    i.src = src
  })
async function readStillImage(data: FrozenRegionImage) {
  const bitmap = Array.isArray(data)
  const blob = new Blob(bitmap ? data : [data], { type: bitmap ? 'image/bmp' : 'image/png' })
  const url = URL.createObjectURL(blob)
  return loadImage(url).finally(() => URL.revokeObjectURL(url))
}
function App() {
  const editor = useRef<Editor | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  const liveLayer = useRef<HTMLDivElement>(null)
  const stillLayer = useRef<HTMLDivElement>(null)
  const [video, setVideo] = useState<HTMLVideoElement | null>(null)
  const [still, setStill] = useState<HTMLCanvasElement | HTMLImageElement | null>(null)
  const activeCapture = useRef<LiveCapture | null>(null)
  const [size, setSize] = useState({ w: 1600, h: 900 })
  const [crop, setCrop] = useState<CaptureRect>({ ...FULL })
  const [area, setArea] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  const [mode, setMode] = useState<'blank' | 'live' | 'frozen' | 'image'>('blank')
  const [label, setLabel] = useState('Whiteboard')
  const [sourcePicker, setSourcePicker] = useState<{ sources?: Source[]; attempt: number } | null>(
    null,
  )
  const pickerAttempt = useRef(0)
  const pickerOpen = sourcePicker !== null
  const sources = sourcePicker?.sources
  const [displays, setDisplays] = useState<{ id: number; label: string; current: boolean }[]>([])
  const [status, setStatus] = useState('')
  const [toastVisible, setToastVisible] = useState(false)
  const [fit, setFit] = useState(false)
  const [controlling, setControlling] = useState(false)
  useEffect(() => {
    setControlling(false)
  }, [mode])
  const [toolbarHidden, setToolbarHidden] = useState(false)
  const [busy, setBusy] = useState(false)
  const exporting = useRef(false)
  const pngWorker = useRef<Worker | null>(null)
  const stillPng = useRef<StillPng | null>(null)
  const recentPngs = useRef<RecentPng[]>([])
  const pendingPng = useRef<PendingPng | null>(null)
  const clipboardRevisions = useRef(new WeakMap<Blob, number | Promise<number>>())
  useEffect(() => {
    if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return
    let worker: Worker
    try {
      worker = new Worker(new URL('./png.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      return
    }
    pngWorker.current = worker
    worker.addEventListener('error', () => {
      if (pngWorker.current === worker) pngWorker.current = null
    })
    return () => {
      pngWorker.current = null
      worker.terminate()
    }
  }, [])
  const [selecting, setSelecting] = useState<'crop' | 'snip' | null>(null)
  const [ready, setReady] = useState(false)
  const sourceAttempt = useRef(0)
  const [navigation, setNavigation] = useState<{ x: number; y: number; z: number } | null>(null)
  useLayoutEffect(() => {
    setNavigation(null)
  }, [crop, size, fit])
  const view = canvasView(
    size.w,
    size.h,
    crop,
    Math.max(1, area.width),
    Math.max(1, area.height),
    fit,
    navigation,
  )
  const picture = mode === 'live' ? video : mode === 'blank' ? null : still
  useLayoutEffect(() => {
    stillPng.current = null
    recentPngs.current = []
  }, [picture])
  const state = useRef({ mode, crop, size, view, picture })
  state.current = { mode, crop, size, view, picture }
  const navigate = (steps: ViewStep[]) => {
    const s = state.current
    const width = Math.max(1, area.width)
    const height = Math.max(1, area.height)
    let view = s.view
    let next = null
    for (const { scale, from, to } of steps) {
      next = navigateView(view, s.size.w, s.size.h, width, height, scale, from, to)
      view = canvasView(s.size.w, s.size.h, s.crop, width, height, fit, next)
    }
    state.current = { ...s, view }
    setNavigation(next)
  }
  const viewBasis = useMemo(() => ({ area, crop, size, fit }), [area, crop, size, fit])
  useViewGestures(
    stage,
    mode !== 'blank' && !selecting && !pickerOpen && !busy,
    viewBasis,
    navigate,
  )
  const sourceDialog = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!status) return
    setToastVisible(true)
    const timer = setTimeout(() => setToastVisible(false), 5000)
    return () => clearTimeout(timer)
  }, [status])
  useEffect(() => {
    if (!pickerOpen) return
    const frame = requestAnimationFrame(() =>
      sourceDialog.current?.querySelector<HTMLButtonElement>('button')?.focus(),
    )
    return () => {
      cancelAnimationFrame(frame)
      document.querySelector<HTMLButtonElement>('.source-button')?.focus()
    }
  }, [pickerOpen])
  const fail = (error: unknown) =>
    setStatus(error instanceof Error ? error.message : 'Something went wrong. Please try again.')
  const stopStream = () => {
    activeCapture.current?.stream.getTracks().forEach((t) => {
      t.onended = null
      t.stop()
    })
    activeCapture.current = null
  }
  useEffect(
    () => () => {
      sourceAttempt.current++
      pickerAttempt.current++
      stopStream()
    },
    [],
  )
  // Let the browser present the video directly. React updates the clip and transform on view changes.
  useLayoutEffect(() => {
    if (video) {
      liveLayer.current?.append(video)
      clearStartupPreview()
    }
    return () => video?.remove()
  }, [video])
  useLayoutEffect(() => {
    if (still) stillLayer.current?.append(still)
    return () => still?.remove()
  }, [still])
  useLayoutEffect(() => {
    if (mode !== 'live' || !video) return
    const syncSize = () => {
      const { videoWidth: w, videoHeight: h } = video
      if (w && h) setSize((size) => (size.w === w && size.h === h ? size : { w, h }))
    }
    video.addEventListener('resize', syncSize)
    syncSize()
    return () => video.removeEventListener('resize', syncSize)
  }, [mode, video])
  useLayoutEffect(() => {
    const element = stage.current
    if (!element) return
    const resize = ({ width, height }: DOMRectReadOnly) =>
      setArea((area) => (area.width === width && area.height === height ? area : { width, height }))
    resize(element.getBoundingClientRect())
    const observer = new ResizeObserver(([entry]) => resize(entry.contentRect))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const minZoom = Math.min(0.125, view.zoom)
  const maxZoom = Math.max(8, view.zoom)
  useLayoutEffect(() => {
    editor.current?.setCameraOptions({ zoomSteps: [minZoom, maxZoom] })
  }, [minZoom, maxZoom, ready])
  useLayoutEffect(() => {
    editor.current?.setCamera(
      { x: -view.page.x, y: -view.page.y, z: view.zoom },
      { force: true, immediate: true },
    )
  }, [view.page.x, view.page.y, view.zoom, ready])
  function showCapture(video: HTMLVideoElement, nextCrop: CaptureRect) {
    setStill(null)
    const { videoWidth: w, videoHeight: h } = video
    setSize((size) => (size.w === w && size.h === h ? size : { w, h }))
    setCrop(nextCrop)
    setMode('live')
    setControlling(false)
    closeSourcePicker()
    setStatus('Live picture. Ink stays fixed when the source moves. Freeze to mark up a frame.')
  }
  function showStill(image: HTMLImageElement, mode: 'image' | 'frozen') {
    clearStartupPreview()
    stopStream()
    setVideo(null)
    setStill(image)
    setSize({ w: image.naturalWidth, h: image.naturalHeight })
    setCrop({ ...FULL })
    setMode(mode)
  }
  async function receiveFrozenRegion(data: FrozenRegionImage) {
    const attempt = ++sourceAttempt.current
    setBusy(true)
    try {
      const image = await readStillImage(data)
      if (attempt !== sourceAttempt.current) return
      showStill(image, 'frozen')
      setFit(true)
      closeSourcePicker()
      setLabel('Frozen region')
      setStatus('Region frozen. Draw on it, then copy or save.')
    } catch (error) {
      if (attempt === sourceAttempt.current) fail(error)
    } finally {
      if (attempt === sourceAttempt.current) setBusy(false)
    }
  }
  const startCapture = async (
    selection?: { id: string; crop?: CaptureRect; reuseStream?: boolean; offer?: number },
    startupCapture?: Promise<LiveCapture>,
  ) => {
    const id = selection?.id
    const nextCrop = selection?.crop ?? { ...FULL }
    const attempt = ++sourceAttempt.current
    setBusy(true)
    let next: LiveCapture | null = null
    try {
      if (!startupCapture) clearStartupPreview()
      if (id && window.desktop && !selection?.crop)
        await window.desktop.selectSource(id, selection?.offer)
      if (attempt !== sourceAttempt.current) return
      const capture = activeCapture.current
      if (
        selection?.reuseStream &&
        capture &&
        capture.sourceId === id &&
        capture.stream.active &&
        capture.video.videoWidth
      ) {
        if (capture.video.paused || state.current.mode === 'frozen') await capture.video.play()
        if (attempt !== sourceAttempt.current || activeCapture.current !== capture) return
        if (capture.stream.active) {
          showCapture(capture.video, nextCrop)
          return
        }
      }
      next = await (startupCapture ?? openCaptureStream(id))
      const { stream, video } = next
      if (attempt !== sourceAttempt.current) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      if (!stream.active) throw new Error('Screen sharing ended before the canvas was ready.')
      stopStream()
      setVideo(video)
      activeCapture.current = next
      const track = stream.getVideoTracks()[0]
      track.onended = () => {
        if (state.current.mode !== 'frozen') freezeFrame(video)
        stopStream()
        setVideo(null)
        setMode('frozen')
        setStatus('Screen sharing ended. The last frame and your ink are still available.')
      }
      setLabel(sources?.find((s) => s.id === id)?.name || track.label || 'Screen')
      showCapture(video, nextCrop)
    } catch (error) {
      next?.stream.getTracks().forEach((t) => t.stop())
      if (attempt === sourceAttempt.current) {
        clearStartupPreview()
        if (selection?.offer !== undefined) closeSourcePicker()
        fail(error)
      }
    } finally {
      if (attempt === sourceAttempt.current) setBusy(false)
    }
  }
  function freezeFrame(source: HTMLVideoElement) {
    const c = document.createElement('canvas')
    c.width = source.videoWidth
    c.height = source.videoHeight
    c.getContext('2d')!.drawImage(source, 0, 0)
    setSize((size) =>
      size.w === c.width && size.h === c.height ? size : { w: c.width, h: c.height },
    )
    setStill(c)
  }
  async function toggleFreeze() {
    if (mode === 'live' && video) {
      freezeFrame(video)
      // Keep the stream available for Resume while the still owns the visible frame.
      video.pause()
      setMode('frozen')
      setStatus('Frozen. Your source can keep changing while you draw.')
      return
    }
    const capture = activeCapture.current
    if (mode !== 'frozen' || !capture?.stream.active) return
    try {
      await capture.video.play()
      if (
        activeCapture.current !== capture ||
        !capture.stream.active ||
        state.current.mode !== 'frozen'
      )
        return
      setStill(null)
      setMode('live')
      setStatus('Live picture resumed. Ink stays in place.')
    } catch (error) {
      if (activeCapture.current === capture && capture.stream.active) fail(error)
    }
  }
  function closeSourcePicker() {
    pickerAttempt.current++
    setSourcePicker(null)
  }
  async function chooseSource() {
    setToolbarHidden(false)
    const desktop = window.desktop
    if (!desktop) return startCapture()
    const attempt = ++pickerAttempt.current
    setSourcePicker({ attempt })
    try {
      const options = await desktop.sources()
      if (pickerAttempt.current !== attempt) return
      setSourcePicker({ attempt, sources: options })
      if (!options.length) return
      const capture = sourceAttempt.current
      const loadPreviews = async () => {
        if (pickerAttempt.current !== attempt || sourceAttempt.current !== capture) return
        try {
          const previews = await desktop.sources(true)
          const thumbnails = new Map(previews.map((source) => [source.id, source.thumbnail]))
          setSourcePicker((picker) => {
            if (picker?.attempt !== attempt || !picker.sources) return picker
            return {
              attempt,
              sources: picker.sources.map((source) => ({
                ...source,
                thumbnail: thumbnails.get(source.id),
              })),
            }
          })
        } catch {
          // The source names remain usable if Windows cannot supply preview images.
        }
      }
      // Give the source buttons a paint before asking Windows for preview pixels.
      requestAnimationFrame(() => requestAnimationFrame(() => void loadPreviews()))
    } catch (error) {
      if (pickerAttempt.current === attempt) {
        closeSourcePicker()
        fail(error)
      }
    }
  }
  async function pasteScreenshot() {
    if (!window.desktop) return
    try {
      const data = await window.desktop.clipboardImage()
      if (!data) {
        setStatus('No image on the clipboard. Capture with Win + Shift + S, then paste here.')
        return
      }
      const image = await readStillImage(data)
      sourceAttempt.current++
      showStill(image, 'image')
      setLabel('Pasted screenshot')
      setStatus('Screenshot ready. Draw, then copy or save the result.')
    } catch (error) {
      fail(error)
    }
  }
  function whiteboard() {
    sourceAttempt.current++
    clearStartupPreview()
    stopStream()
    setVideo(null)
    setStill(null)
    setMode('blank')
    setLabel('Whiteboard')
    setStatus('Blank canvas. Your existing ink is still here.')
  }
  function inkBoundsForView(view: ReturnType<typeof canvasView>, rect?: CaptureRect) {
    const { page } = view
    const ink = pixelRect(rect ?? FULL, page.w, page.h)
    return new Box(page.x + ink.x, page.y + ink.y, ink.w, ink.h)
  }
  async function composite(
    { picture, view }: typeof state.current,
    rect?: CaptureRect,
    preparedInk?: HTMLImageElement | null,
  ) {
    const { page, source } = view
    const pageWidth = Math.max(1, Math.round(page.w))
    const pageHeight = Math.max(1, Math.round(page.h))
    const region = pixelRect(rect ?? FULL, pageWidth, pageHeight)
    const output = document.createElement('canvas')
    output.width = Math.max(1, Math.round(region.w))
    output.height = Math.max(1, Math.round(region.h))
    const ctx = output.getContext('2d', { alpha: false })!
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, output.width, output.height)
    // Sample the live picture before awaiting the ink. The final canvas clips both layers to the snip.
    if (picture && (!(picture instanceof HTMLVideoElement) || picture.readyState >= 2)) {
      ctx.save()
      ctx.scale(output.width / region.w, output.height / region.h)
      ctx.translate(-region.x, -region.y)
      ctx.drawImage(
        picture,
        source.x,
        source.y,
        source.w,
        source.h,
        source.x - page.x,
        source.y - page.y,
        source.w,
        source.h,
      )
      ctx.restore()
    }
    const overlay =
      preparedInk === undefined
        ? await renderExportInk(editor.current!, inkBoundsForView(view, rect))
        : preparedInk
    if (overlay) ctx.drawImage(overlay, 0, 0, output.width, output.height)
    return output
  }
  async function exportImage(action: 'copy' | 'save', rect?: CaptureRect) {
    if (exporting.current) return
    exporting.current = true
    setBusy(true)
    try {
      const desktop = window.desktop
      if (action === 'save' && desktop) {
        // Start the picker and compose the selected frame in parallel.
        const [request, png] = await Promise.allSettled([
          desktop.beginSave(),
          renderPng(rect).then((blob) => blob.arrayBuffer()),
        ])
        if (request.status === 'rejected') throw request.reason
        const saved = await desktop.save(
          request.value,
          png.status === 'fulfilled' ? png.value : null,
        )
        if (!saved) {
          setStatus('Save canceled. Your canvas is unchanged.')
          return
        }
        if (png.status === 'rejected') throw png.reason
        setStatus(`Saved ${saved.name}`)
        return
      }
      const blob = await renderPng(rect)
      if (action === 'copy') {
        if (desktop) {
          const revision = await clipboardRevisions.current.get(blob)
          if (!revision || !(await desktop.copy(revision))) {
            const written = await desktop.copy(await blob.arrayBuffer())
            if (written) clipboardRevisions.current.set(blob, written)
          }
        } else await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
        setStatus('Copied picture + ink. Paste into your chat with Ctrl + V.')
      } else {
        const a = document.createElement('a')
        const url = URL.createObjectURL(blob)
        a.href = url
        a.download = 'Live Canvas.png'
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        setStatus('Image saved.')
      }
    } catch (error) {
      fail(error)
    } finally {
      exporting.current = false
      setBusy(false)
    }
  }
  async function renderPng(rect?: CaptureRect) {
    const frame = state.current
    const { mode, picture, view } = frame
    if (mode === 'live' || picture instanceof HTMLVideoElement)
      return encodePng(await composite(frame, rect))

    const ed = editor.current!
    const snapshot = pngSnapshot(ed, picture, view, rect)
    const pending = pendingPng.current
    if (
      pending &&
      pending.snapshot.shapes === snapshot.shapes &&
      samePngView(pending.snapshot, snapshot)
    ) {
      pending.claimed = true
      return pending.result
    }
    pendingPng.current = null
    return renderStaticPng(ed, frame, snapshot, rect)
  }
  function isPngSnapshotCurrent(ed: Editor, snapshot: PngSnapshot, rect?: CaptureRect) {
    const { mode, picture, view } = state.current
    if (mode === 'live' || picture instanceof HTMLVideoElement) return false
    const current = pngSnapshot(ed, picture, view, rect)
    return current.shapes === snapshot.shapes && samePngView(current, snapshot)
  }
  function prepareClipboardPng(blob: Blob, isCurrent: () => boolean) {
    const prepareCopy = window.desktop?.prepareCopy
    const revisions = clipboardRevisions.current
    if (!prepareCopy || blob.size > stillPngBudget || revisions.has(blob)) return
    const request = blob
      .arrayBuffer()
      .then((data) => (isCurrent() ? prepareCopy(data) : 0))
      .catch(() => 0)
    revisions.set(blob, request)
    void request.then((revision) => {
      if (revisions.get(blob) !== request) return
      if (revision) revisions.set(blob, revision)
      else revisions.delete(blob)
    })
  }
  async function renderStaticPng(
    ed: Editor,
    frame: typeof state.current,
    snapshot: PngSnapshot,
    rect?: CaptureRect,
    checkPending?: (fullRender?: boolean) => void,
  ) {
    const { shapes } = snapshot
    const cached = stillPng.current
    const sameFrame = cached && samePngView(cached, snapshot)
    if (sameFrame && cached.shapes === shapes) return cached.blob

    const inkBounds = inkBoundsForView(frame.view, rect)
    const inkShapes = getExportInkShapes(ed, inkBounds)
    const { visibleInk } = inkShapes
    const recent = recentPngs.current
    // Undo or an erase can restore a previously exported view. Compare the visible records in
    // drawing order so an offscreen edit has no effect on the lookup.
    if (visibleInk) {
      const index = recent.findIndex(
        (entry) =>
          samePngView(entry, snapshot) &&
          entry.ink.length === visibleInk.length &&
          visibleInk.every((shape, i) => entry.ink[i] === shape),
      )
      if (index !== -1) {
        const [entry] = recent.splice(index, 1)
        recent.unshift(entry)
        return entry.blob
      }
    }

    const overlay = await renderExportInk(ed, inkBounds, inkShapes, checkPending)
    checkPending?.()
    // Reuse the encoded image when changes outside the export leave its ink layer intact.
    const blob =
      sameFrame && cached.overlay === overlay
        ? cached.blob
        : await encodePng(await composite(frame, rect, overlay))
    // Freehand ink uses no fonts, external assets, or bindings that can change independently.
    if (
      blob.size <= stillPngBudget &&
      isPngSnapshotCurrent(ed, snapshot, rect) &&
      shapes.every((shape) => shape.type === 'draw' || shape.type === 'highlight')
    ) {
      const { shapes: _, ...view } = snapshot
      const viewPng = { ...view, blob }
      stillPng.current = { ...snapshot, blob, overlay }
      if (visibleInk) {
        let bytes = blob.size
        recentPngs.current = [
          { ...viewPng, ink: visibleInk },
          ...recentPngs.current
            .filter((entry) => entry.blob !== blob)
            .slice(0, maxRecentPngs - 1)
            .filter((entry) => (bytes += entry.blob.size) <= stillPngBudget),
        ]
      }
    }
    return blob
  }
  useEffect(() => {
    const ed = editor.current
    if (!ready || !ed) return
    let timer = 0
    let idle = 0
    const cancelPreparation = () => {
      if (timer) window.clearTimeout(timer)
      if (idle) window.cancelIdleCallback(idle)
      timer = idle = 0
      pendingPng.current = null
    }
    const onEditorEvent = (info: TLEventInfo) => {
      if (info.name === 'pointer_down' || info.name === 'pinch_start') cancelPreparation()
    }
    const onDocumentChange = ed.store.listen(
      ({ changes }) => {
        if (state.current.mode === 'live' || ed.inputs.getIsPointing()) return
        if (
          !Object.values(changes.added).some((record) => record.typeName === 'shape') &&
          !Object.values(changes.removed).some((record) => record.typeName === 'shape') &&
          !Object.values(changes.updated).some(([, record]) => record.typeName === 'shape')
        )
          return
        cancelPreparation()
        timer = window.setTimeout(() => {
          timer = 0
          idle = window.requestIdleCallback(() => {
            idle = 0
            const frame = state.current
            const { mode, picture, view } = frame
            if (
              exporting.current ||
              ed.inputs.getIsPointing() ||
              document.visibilityState !== 'visible' ||
              mode === 'live' ||
              picture instanceof HTMLVideoElement ||
              view.page.w * view.page.h > 8_500_000
            )
              return
            const snapshot = pngSnapshot(ed, picture, view)
            if (
              snapshot.shapes.length < 96 ||
              !snapshot.shapes.every(
                (shape) =>
                  (shape.type === 'draw' || shape.type === 'highlight') && shape.props.isComplete,
              )
            )
              return
            const checkPending = (fullRender = false) => {
              if (
                !pending.claimed &&
                (fullRender ||
                  pendingPng.current !== pending ||
                  !isPngSnapshotCurrent(ed, snapshot))
              )
                throw new DOMException('PNG preparation was canceled.', 'AbortError')
            }
            const result = Promise.resolve().then(() =>
              renderStaticPng(ed, frame, snapshot, undefined, checkPending),
            )
            const pending = { snapshot, claimed: false, result }
            pendingPng.current = pending
            const clearPending = () => {
              if (pendingPng.current === pending) pendingPng.current = null
            }
            void result.then((blob) => {
              const isCurrent = () =>
                !ed.inputs.getIsPointing() && isPngSnapshotCurrent(ed, snapshot)
              if (pendingPng.current === pending && !pending.claimed && isCurrent())
                prepareClipboardPng(blob, isCurrent)
              clearPending()
            }, clearPending)
          })
        }, preparePngDelay)
      },
      { scope: 'document', source: 'user' },
    )
    ed.on('before-event', onEditorEvent)
    return () => {
      cancelPreparation()
      onDocumentChange()
      ed.off('before-event', onEditorEvent)
    }
  }, [ready])
  async function encodePng(output: HTMLCanvasElement) {
    const worker = pngWorker.current
    if (worker) {
      try {
        return await encodeInWorker(output, worker)
      } catch {
        // A failed request can fall back without terminating other encodes.
      }
    }
    return new Promise<Blob>((resolve, reject) =>
      output.toBlob((result) => {
        if (result) resolve(result)
        else reject(new Error('Could not encode the image.'))
      }, 'image/png'),
    )
  }
  useEffect(() => {
    window.desktop?.displays().then(setDisplays).catch(fail)
    const off = window.desktop?.onCapture((data) => {
      if ('still' in data) void receiveFrozenRegion(data.still)
      else void startCapture({ id: data.sourceId, crop: data.crop, reuseStream: data.reuseStream })
    })
    const command = window.desktop?.onCommand((value) => {
      if (value === 'paste') void pasteScreenshot()
      else if (typeof value === 'object') fail(new Error(value.error))
    })
    const startup = takeStartupCapture()
    if (startup.pending) {
      const { request, capture } = startup.pending
      void startCapture({ id: request.sourceId, crop: request.crop }, capture)
    }
    if (startup.still) void receiveFrozenRegion(startup.still)
    if (startup.error) fail(startup.error)
    return () => {
      off?.()
      command?.()
    }
  }, [])
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSelecting(null)
        closeSourcePicker()
      }
      const target = event.target as HTMLElement
      if (target.closest('input,textarea,[contenteditable="true"]')) return
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'c') {
        event.preventDefault()
        void exportImage('copy')
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void exportImage('save')
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  })
  function finishSelection(rect: CaptureRect) {
    if (!selecting) return
    setSelecting(null)
    if (selecting === 'crop') {
      const next = cropFromView(rect, view, size.w, size.h)
      if (next) {
        setCrop(next)
        setStatus('View cropped. Reset crop restores the original framing.')
      }
    } else void exportImage('save', rect)
  }
  return (
    <div className="app">
      <div className="stage" ref={stage}>
        <div className="surface">
          <div
            className="picture"
            role="img"
            aria-label="Captured screen background"
            hidden={!picture}
            style={
              {
                ...view.pointerFrame,
                '--picture-width': `${size.w}px`,
                '--picture-height': `${size.h}px`,
                '--picture-transform': `translate(${-view.pointerCrop.x * size.w * view.zoom}px, ${-view.pointerCrop.y * size.h * view.zoom}px) scale(${view.zoom})`,
              } as React.CSSProperties
            }
          >
            <div ref={liveLayer} hidden={mode !== 'live'} />
            <div ref={stillLayer} hidden={mode === 'live'} />
          </div>
          <Tldraw
            assetUrls={assetUrls}
            licenseKey={import.meta.env.VITE_TLDRAW_LICENSE_KEY || undefined}
            components={components}
            options={{ camera }}
            onMount={(ed) => {
              editor.current = ed
              ed.user.updateUserPreferences({ colorScheme: 'light' })
              ed.setCurrentTool('draw')
              setReady(true)
            }}
          >
            <PointerControl
              controlling={controlling}
              stopControl={() => setControlling(false)}
              live={mode === 'live' && !selecting && !pickerOpen && !busy}
              sourceId={activeCapture.current?.sourceId || ''}
              crop={view.pointerCrop}
              frame={view.pointerFrame}
              onStatus={setStatus}
            />
            <CanvasChrome
              controlling={controlling}
              setControlling={setControlling}
              mode={mode}
              label={label}
              busy={busy}
              canResume={mode === 'frozen' && !!activeCapture.current?.stream.active}
              fit={fit}
              cropped={crop.w !== 1 || crop.h !== 1}
              chooseSource={() => void chooseSource()}
              captureRegion={() => void window.desktop?.cropScreen().catch(fail)}
              snipRegion={() => void window.desktop?.snipScreen().catch(fail)}
              paste={() => void pasteScreenshot()}
              blank={whiteboard}
              crop={() => setSelecting('crop')}
              resetCrop={() => setCrop({ ...FULL })}
              setFit={setFit}
              freeze={() => void toggleFreeze()}
              copy={() => void exportImage('copy')}
              save={() => void exportImage('save')}
              snip={() => setSelecting('snip')}
              status={setStatus}
              displays={displays}
              moveDisplay={async (id) => {
                try {
                  await window.desktop!.moveTo(id)
                  setDisplays(await window.desktop!.displays())
                } catch (error) {
                  fail(error)
                }
              }}
              hidden={toolbarHidden || !!selecting}
              setHidden={setToolbarHidden}
            />
          </Tldraw>
          {mode !== 'blank' && !selecting && !pickerOpen && (
            <div className="view-controls glass" role="group" aria-label="View zoom">
              <button
                aria-label="Zoom out"
                title="Zoom out"
                disabled={busy}
                onClick={() => navigate([{ scale: 1 / 1.25 }])}
              >
                -
              </button>
              <button
                className="zoom-reset"
                aria-label="Reset view zoom"
                title="Return to selected crop"
                disabled={busy}
                onClick={() => setNavigation(null)}
              >
                {Math.round(
                  (view.zoom / Math.min(area.width / size.w, area.height / size.h)) * 100,
                )}
                %
              </button>
              <button
                aria-label="Zoom in"
                title="Zoom in"
                disabled={busy}
                onClick={() => navigate([{ scale: 1.25 }])}
              >
                +
              </button>
            </div>
          )}
          {selecting && <SelectionOverlay action={selecting} onSelect={finishSelection} />}
        </div>
      </div>
      <div className={`status-toast glass ${toastVisible || busy ? 'visible' : ''}`} role="status">
        {busy ? 'Working…' : status}
      </div>
      {pickerOpen && (
        <div className="scrim" onClick={closeSourcePicker}>
          <section
            ref={sourceDialog}
            className="source-picker"
            role="dialog"
            aria-modal="true"
            aria-label="Choose a screen or window"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key !== 'Tab') return
              const buttons = [
                ...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
              ]
              const first = buttons[0],
                last = buttons[buttons.length - 1]
              if (e.shiftKey && document.activeElement === first) {
                e.preventDefault()
                last?.focus()
              } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault()
                first?.focus()
              }
            }}
          >
            <div className="picker-heading">
              <div>
                <h2>Bring a screen into view</h2>
                <p>Choose a monitor or a window to draw over.</p>
              </div>
              <button onClick={closeSourcePicker}>Cancel</button>
            </div>
            {!sources?.length && (
              <p aria-live="polite">
                {sources ? 'No screens or windows available.' : 'Loading screens and windows…'}
              </p>
            )}
            <div className="source-grid">
              {sources?.map((source) => (
                <button
                  key={source.id}
                  disabled={busy}
                  onClick={() => startCapture(source)}
                  title={source.name}
                >
                  <span className="source-preview">
                    {source.thumbnail && <img src={source.thumbnail} alt="" loading="lazy" />}
                  </span>
                  <span className="source-name">{source.name}</span>
                </button>
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
createRoot(document.getElementById('root')!).render(
  needsTldrawKey ? (
    <div style={{ padding: 40, maxWidth: 680 }}>
      <h2>Add your tldraw key to finish this desktop build</h2>
      <p>
        Put VITE_TLDRAW_LICENSE_KEY in .env.local and rebuild. You can use Launch Live Canvas.vbs to
        run the development prototype while you finish setup.
      </p>
    </div>
  ) : (
    <App />
  ),
)
