import { b64Vecs, type Box, type Editor, type TLDrawShape, type TLShapeId } from 'tldraw'

type Segments = TLDrawShape['props']['segments']
type StrokeBounds = { left: number; top: number; right: number; bottom: number }

// Match tldraw's default per-stroke limit. Keep larger imported paths in the export.
const maxPointsPerStroke = 600
const strokeBounds = new WeakMap<Segments, StrokeBounds | null>()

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
