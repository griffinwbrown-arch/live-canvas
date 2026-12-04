import type { Editor, TLDrawShape, TLHighlightShape, TLShapeId } from 'tldraw'

type FreehandShape = TLDrawShape | TLHighlightShape
type StrokeSvg = { foreground: string; background?: string }
export type FreehandSvg = { header: string; strokes: Map<FreehandShape, StrokeSvg> }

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

// tldraw emits top-level stroke backgrounds first, followed by the foregrounds in page order.
// Only retain plain groups with an empty defs section. All other SVGs use the full exporter.
export async function readFreehandSvg(blob: Blob, shapes: FreehandShape[]) {
  const text = await blob.text()
  const svg = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement
  const [defs, ...groups] = svg.children
  const highlights = shapes.filter((shape) => shape.type === 'highlight')
  if (
    svg.localName !== 'svg' ||
    defs?.localName !== 'defs' ||
    defs.childNodes.length ||
    groups.length !== shapes.length + highlights.length ||
    groups.some((group) => group.localName !== 'g')
  )
    return null

  const strokes = new Map<FreehandShape, StrokeSvg>()
  for (const [index, shape] of shapes.entries()) {
    strokes.set(shape, { foreground: groups[highlights.length + index].outerHTML })
  }
  for (const [index, shape] of highlights.entries()) {
    strokes.get(shape)!.background = groups[index].outerHTML
  }
  return { header: text.slice(0, text.indexOf('>') + 1), strokes }
}

export async function updateFreehandSvg(
  previous: FreehandSvg,
  shapes: FreehandShape[],
  render: (ids: TLShapeId[]) => Promise<Blob>,
) {
  const missing = shapes.filter((shape) => !previous.strokes.has(shape))
  if (missing.length > Math.min(64, shapes.length / 2)) return null
  const changed = missing.length
    ? await readFreehandSvg(await render(missing.map((s) => s.id)), missing)
    : null
  if (missing.length && changed?.header !== previous.header) return null

  const strokes = new Map<FreehandShape, StrokeSvg>()
  const backgrounds: string[] = []
  const foregrounds: string[] = []
  let unchanged = shapes.length === previous.strokes.size
  const before = previous.strokes.keys()
  for (const shape of shapes) {
    const stroke = previous.strokes.get(shape) ?? changed?.strokes.get(shape)
    if (!stroke) return null
    unchanged &&= before.next().value === shape
    strokes.set(shape, stroke)
    foregrounds.push(stroke.foreground)
    if (stroke.background) backgrounds.push(stroke.background)
  }
  return {
    blob: unchanged
      ? null
      : new Blob([previous.header, '<defs/>', ...backgrounds, ...foregrounds, '</svg>'], {
          type: 'image/svg+xml',
        }),
    svg: { header: previous.header, strokes },
  }
}
