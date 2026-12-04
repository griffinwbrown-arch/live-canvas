import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { rectFromPoints } from './geometry.mjs'

type Point = { x: number; y: number }
type Props = { action: 'crop' | 'snip'; onSelect: (rect: CaptureRect) => void }

export function SelectionOverlay({ action, onSelect }: Props) {
  const layer = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; start: Point; current: Point } | null>(null)
  const frame = useRef<number | null>(null)
  const [selection, setSelection] = useState<CaptureRect | null>(null)

  const stopPreview = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
  }

  useLayoutEffect(() => stopPreview, [])

  const clientPoint = (e: PointerEvent<HTMLDivElement>) => ({ x: e.clientX, y: e.clientY })
  const measure = (start: Point, end: Point, bounds: DOMRect) =>
    rectFromPoints(
      start,
      { x: end.x - bounds.left, y: end.y - bounds.top },
      bounds.width,
      bounds.height,
    )

  const begin = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || drag.current) return
    const bounds = e.currentTarget.getBoundingClientRect()
    const current = clientPoint(e)
    drag.current = {
      id: e.pointerId,
      start: { x: current.x - bounds.left, y: current.y - bounds.top },
      current,
    }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return
    drag.current.current = clientPoint(e)
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      if (drag.current && layer.current) {
        const { start, current } = drag.current
        setSelection(measure(start, current, layer.current.getBoundingClientRect()))
      }
    })
  }

  const cancel = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return
    drag.current = null
    stopPreview()
    setSelection(null)
  }

  const finish = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== e.pointerId) return
    const bounds = e.currentTarget.getBoundingClientRect()
    const rect = measure(drag.current.start, clientPoint(e), bounds)
    cancel(e)
    if (rect.w * bounds.width >= 12 && rect.h * bounds.height >= 12) onSelect(rect)
  }

  return (
    <div
      ref={layer}
      className="selection-layer"
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
    >
      <div className="selection-hint">
        {action === 'crop'
          ? 'Drag to crop the live view'
          : 'Drag to save part of the picture + ink'}{' '}
        · Esc to cancel
      </div>
      {selection && (
        <div
          className="selection-rect"
          style={{
            left: `${selection.x * 100}%`,
            top: `${selection.y * 100}%`,
            width: `${selection.w * 100}%`,
            height: `${selection.h * 100}%`,
          }}
        />
      )}
    </div>
  )
}
