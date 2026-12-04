import {
  b64Vecs,
  type Box,
  type Editor,
  type TLDrawShape,
  type TLPageId,
  type TLShapeId,
  type TLTheme,
} from 'tldraw'
import {
  getFreehandShapes,
  readFreehandSvg,
  updateFreehandSvg,
  type FreehandShape,
  type FreehandSvg,
} from './freehandSvg'

type Segments = TLDrawShape['props']['segments']
type StrokeBounds = { left: number; top: number; right: number; bottom: number }

// Match tldraw's default per-stroke limit. Keep larger imported paths in the export.
const maxPointsPerStroke = 600
const strokeBounds = new WeakMap<Segments, StrokeBounds | null>()

const staticShapes = new Set([
  'arrow',
  'draw',
  'frame',
  'geo',
  'group',
  'highlight',
  'line',
  'note',
  'text',
])
type InkImage = {
  page: TLPageId
  shapes: number
  bindings: number
  theme: TLTheme
  colorMode: 'dark' | 'light'
  bounds: string
  fonts: [FontFace, FontFace['status']][]
  image: HTMLImageElement
  visibleInk: FreehandShape[] | null
  freehandSvg: FreehandSvg | null
}
const previousInk = new WeakMap<Editor, InkImage>()

function getStrokeBounds(segments: Segments) {
  const cached = strokeBounds.get(segments)
  if (cached !== undefined) return cached
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  let pointCount = 0
  for (const { type, path, dim } of segments) {
    if (type !== 'free') {
      strokeBounds.set(segments, null)
      return null
    }
    const points = b64Vecs.decodePoints(path, dim)
    pointCount += points.length
    if (pointCount > maxPointsPerStroke) {
      strokeBounds.set(segments, null)
      return null
    }
    for (const { x, y } of points) {
      left = Math.min(left, x)
      top = Math.min(top, y)
      right = Math.max(right, x)
      bottom = Math.max(bottom, y)
    }
  }
  const bounds = Number.isFinite(left + top + right + bottom) ? { left, top, right, bottom } : null
  strokeBounds.set(segments, bounds)
  return bounds
}

export function getInkExportIds(editor: Editor, region: Box) {
  const page = editor.getCurrentPageId()
  const theme = editor.getCurrentTheme()
  // The widest built-in pen and highlighter styles use these theme multipliers. Allow
  // extra room for pressure, smoothed curves, caps, joins, and raster antialiasing.
  const penPadding = (theme.strokeWidth * 5 + 2) * 4 + 4
  const highlightPadding = (theme.fontSize * 2.75 * 1.12 + 2) * 4 + 4
  const shapes = editor.getCurrentPageShapes()
  const ids: TLShapeId[] = []
  let offscreenId: TLShapeId | undefined
  for (const shape of shapes) {
    if (
      (shape.type === 'draw' || shape.type === 'highlight') &&
      shape.parentId === page &&
      shape.rotation === 0 &&
      shape.props.scale === 1 &&
      shape.props.scaleX === 1 &&
      shape.props.scaleY === 1 &&
      editor.getSortedChildIdsForParent(shape.id).length === 0
    ) {
      const bounds = getStrokeBounds(shape.props.segments)
      const padding = shape.type === 'draw' ? penPadding : highlightPadding
      if (
        bounds &&
        (shape.x + bounds.right + padding < region.minX ||
          shape.x + bounds.left - padding > region.maxX ||
          shape.y + bounds.bottom + padding < region.minY ||
          shape.y + bounds.top - padding > region.maxY)
      ) {
        offscreenId ??= shape.id
        continue
      }
    }
    ids.push(shape.id)
  }
  // Keep the frame label when the original page had other shapes. tldraw omits it
  // when a frame is exported on its own.
  if (offscreenId && ids.length === 1 && editor.isShapeFrameLike(ids[0])) ids.push(offscreenId)
  return ids
}

function svgDataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reject
    reader.onload = () => resolve(String(reader.result))
    reader.readAsDataURL(blob)
  })
}

async function loadSvg(blob: Blob, useObjectUrl: boolean): Promise<HTMLImageElement> {
  const url = useObjectUrl ? URL.createObjectURL(blob) : await svgDataUrl(blob)
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = reject
      image.src = url
    })
  } catch (error) {
    if (!useObjectUrl) throw error
    return loadSvg(blob, false)
  } finally {
    if (useObjectUrl) URL.revokeObjectURL(url)
  }
}

export function getExportInkShapes(editor: Editor, bounds: Box) {
  const ids = getInkExportIds(editor, bounds)
  return { ids, visibleInk: ids.length ? getFreehandShapes(editor, ids) : [] }
}

export async function renderExportInk(
  editor: Editor,
  bounds: Box,
  selection?: ReturnType<typeof getExportInkShapes>,
  checkPending?: (fullRender?: boolean) => void,
) {
  const page = editor.getCurrentPageId()
  const shapeHistory = editor.store.query.filterHistory('shape')
  const bindingHistory = editor.store.query.filterHistory('binding')
  const shapes = shapeHistory.get()
  const bindings = bindingHistory.get()
  const theme = editor.getCurrentTheme()
  const colorMode = editor.getColorMode()
  const key = `${bounds.x},${bounds.y},${bounds.w},${bounds.h}`
  const fonts = editor.getContainer().ownerDocument.fonts
  const cached = previousInk.get(editor)
  const reusable =
    cached?.page === page &&
    cached.bindings === bindings &&
    cached.theme === theme &&
    cached.colorMode === colorMode &&
    cached.bounds === key &&
    fonts.status === 'loaded' &&
    fonts.size === cached.fonts.length &&
    Array.from(fonts).every(
      (font, i) => cached.fonts[i][0] === font && cached.fonts[i][1] === font.status,
    )
  if (reusable && cached.shapes === shapes) return cached.image

  const { ids, visibleInk } = selection ?? getExportInkShapes(editor, bounds)
  if (!ids.length) return null
  const lastVisibleInk = reusable ? cached.visibleInk : null
  if (
    lastVisibleInk &&
    visibleInk &&
    lastVisibleInk.length === visibleInk.length &&
    visibleInk.every((shape, index) => lastVisibleInk[index] === shape)
  ) {
    previousInk.set(editor, { ...cached!, shapes })
    return cached!.image
  }
  // The SVG exporter registers temporary fonts while rendering. Match the editor's font set at entry.
  const fontStates: InkImage['fonts'] = Array.from(fonts, (font) => [font, font.status])
  const render = async (ids: TLShapeId[]) => {
    const result = await editor.getSvgString(ids, {
      background: false,
      padding: 0,
      bounds,
      pixelRatio: 1,
      scale: 1,
    })
    if (!result) throw new Error('Could not render the canvas ink.')
    return result.svg
  }
  const freehand = ids.length >= 24 ? visibleInk : null
  const update =
    reusable && cached.freehandSvg && freehand
      ? await updateFreehandSvg(cached.freehandSvg, freehand, render)
      : null
  // Speculative work can reuse cached fragments, but only an export request can start a full render.
  if (!update) checkPending?.(true)
  const text = update ? '' : await render(ids)
  const blob = update?.blob ?? new Blob([text], { type: 'image/svg+xml' })
  checkPending?.()
  // Plain strokes are self-contained. Keep data URLs for SVGs that may embed foreignObject text.
  const image = await loadSvg(blob, !!visibleInk && blob.size >= 256_000)
  checkPending?.()
  // A single cached freehand board can have thousands of long pressure paths.
  const svgLimit = freehand ? 6_000_000 : 1_000_000
  const fitsRasterBudget = image.naturalWidth * image.naturalHeight <= 8_500_000
  let freehandSvg = update?.svg ?? null
  if (!update && freehand && blob.size <= svgLimit && fitsRasterBudget)
    freehandSvg = readFreehandSvg(text, freehand)
  if (
    blob.size <= svgLimit &&
    fitsRasterBudget &&
    editor.getCurrentPageId() === page &&
    shapeHistory.get() === shapes &&
    bindingHistory.get() === bindings &&
    editor.getCurrentTheme() === theme &&
    editor.getColorMode() === colorMode &&
    fonts.status === 'loaded' &&
    editor.getCurrentPageShapes().every((shape) => staticShapes.has(shape.type))
  )
    previousInk.set(editor, {
      page,
      shapes,
      bindings,
      theme,
      colorMode,
      bounds: key,
      fonts: fontStates,
      image,
      visibleInk,
      freehandSvg,
    })
  return image
}
