import type { Editor, TLDrawShape, TLHighlightShape, TLShapeId } from 'tldraw'

export type FreehandShape = TLDrawShape | TLHighlightShape
type StrokeSvg = { foreground: string; background?: string }
export type FreehandSvg = { header: string; strokes: Map<FreehandShape, StrokeSvg> }
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const copyFragment = (text: string) => decoder.decode(encoder.encode(text))

export function getFreehandShapes(editor: Editor, ids: TLShapeId[]) {
  const page = editor.getCurrentPageId()
  const pageShapes = editor.getCurrentPageShapesSorted()
  if (pageShapes.length > editor.options.maxShapesPerPage) return null
  const selected = new Set(ids)
  const shapes: FreehandShape[] = []
  for (const shape of pageShapes) {
    if (
      shape.parentId !== page ||
      (shape.type !== 'draw' && shape.type !== 'highlight') ||
      (shape.type === 'draw' && shape.props.fill === 'pattern')
    )
      return null
    if (!selected.has(shape.id)) continue
    if (editor.isShapeHidden(shape)) return null
    shapes.push(shape)
  }
  return shapes.length === ids.length ? shapes : null
}

// The built-in exporter serializes this subset as a root SVG, empty defs, and adjacent groups.
// Slice its original markup instead of building a second DOM just to serialize each group again.
function splitFreehandGroups(text: string) {
  const headerEnd = text.indexOf('>') + 1
  const defs = '<defs/>'
  if (!text.startsWith('<svg ') || !text.startsWith(defs, headerEnd)) return null
  let start = headerEnd + defs.length
  let depth = 0
  const groups: string[] = []
  // Attribute values on the serialized SVG have escaped angle brackets.
  for (const match of text.matchAll(/<g(?=[\s/>])[^>]*>|<\/g>/g)) {
    const tag = match[0]
    if (depth === 0 && (match.index !== start || tag === '</g>')) return null
    if (tag === '</g>') depth--
    else if (!tag.endsWith('/>')) depth++
    if (depth === 0) {
      const end = match.index + tag.length
      groups.push(text.slice(start, end))
      start = end
    }
  }
  if (depth !== 0 || text.slice(start) !== '</svg>') return null
  return { header: text.slice(0, headerEnd), groups }
}

export function readFreehandSvg(text: string, shapes: FreehandShape[], copyGroups = false) {
  const parts = splitFreehandGroups(text)
  if (!parts) return null
  const highlights = shapes.filter((shape) => shape.type === 'highlight')
  // tldraw emits the highlights' backgrounds first, then the foregrounds in page order.
  if (parts.groups.length !== shapes.length + highlights.length) return null
  // A surviving stroke should not keep the rest of an earlier edit batch in memory.
  const groups = copyGroups ? parts.groups.map(copyFragment) : parts.groups

  const strokes = new Map<FreehandShape, StrokeSvg>()
  for (const [index, shape] of shapes.entries()) {
    strokes.set(shape, { foreground: groups[highlights.length + index] })
  }
  for (const [index, shape] of highlights.entries()) {
    strokes.get(shape)!.background = groups[index]
  }
  return { header: copyFragment(parts.header), strokes }
}

export async function updateFreehandSvg(
  previous: FreehandSvg,
  shapes: FreehandShape[],
  render: (ids: TLShapeId[]) => Promise<string>,
) {
  const missing = shapes.filter((shape) => !previous.strokes.has(shape))
  if (missing.length > Math.min(64, shapes.length / 2)) return null
  const changed = missing.length
    ? readFreehandSvg(await render(missing.map((s) => s.id)), missing, missing.length > 1)
    : null
  if (missing.length && changed?.header !== previous.header) return null

  const strokes = new Map<FreehandShape, StrokeSvg>()
  const backgrounds: string[] = []
  const foregrounds: string[] = []
  for (const shape of shapes) {
    const stroke = previous.strokes.get(shape) ?? changed?.strokes.get(shape)
    if (!stroke) return null
    strokes.set(shape, stroke)
    foregrounds.push(stroke.foreground)
    if (stroke.background) backgrounds.push(stroke.background)
  }
  return {
    blob: new Blob(
      [[previous.header, '<defs/>', ...backgrounds, ...foregrounds, '</svg>'].join('')],
      {
        type: 'image/svg+xml',
      },
    ),
    svg: { header: previous.header, strokes },
  }
}
