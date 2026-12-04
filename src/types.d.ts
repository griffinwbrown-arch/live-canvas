type CaptureRect = { x: number; y: number; w: number; h: number }
type LiveCaptureSelection = { sourceId: string; crop: CaptureRect; reuseStream: boolean }
type FrozenRegionImage = ArrayBuffer | [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>]
type CaptureSelection = LiveCaptureSelection | { still: FrozenRegionImage }
type Source = { id: string; name: string; displayId: string; thumbnail?: string; offer?: number }
interface Window {
  desktop?: {
    sources(includePreviews?: boolean): Promise<Source[]>
    selectSource(id: string, offer?: number): Promise<void>
    setControl(id: string | null): Promise<void>
    pointerInput(event: {
      kind: string
      x?: number
      y?: number
      button?: number
      buttons?: number
      dx?: number
      dy?: number
      modifiers?: number
      keyCode?: number
      text?: string
    }): Promise<void>
    displays(): Promise<{ id: number; label: string; current: boolean }[]>
    moveTo(id: number): Promise<void>
    windowState(): Promise<{ fullscreen: boolean }>
    windowAction(action: 'minimize' | 'fullscreen' | 'close'): Promise<void>
    onWindowState(fn: (value: { fullscreen: boolean }) => void): () => void
    cropScreen(): Promise<void>
    snipScreen(): Promise<void>
    captureReady(): Promise<void>
    prepareCopy(data: ArrayBuffer): Promise<number>
    copy(data: ArrayBuffer | number): Promise<number>
    beginSave(): Promise<number>
    save(token: number, data: ArrayBuffer | null): Promise<{ name: string } | null>
    clipboardImage(): Promise<ArrayBuffer | null>
    onCapture(fn: (data: CaptureSelection) => void): () => void
    onCommand(fn: (command: string | { error: string }) => void): () => void
  }
}
