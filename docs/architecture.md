# Architecture

Live Canvas is a local Electron app with a React/tldraw renderer and an optional Windows input helper.

```mermaid
flowchart TD
  OS[Windows screen / window] -->|getDisplayMedia video stream| BG[Clipped video background]
  TL[tldraw annotations] --> VIEW[Shared source-space camera]
  BG --> VIEW
  VIEW --> PNG[Composite PNG → clipboard / file]
  UI[Explicit screen-control mode] --> IPC[Validated main-frame IPC]
  IPC --> NATIVE[Windows input helper]
  NATIVE -->|Windows messages| OS
```

## Rendering and coordinates

Capture runs at a requested maximum of 30 fps. Chromium presents the video directly beneath the annotations. React updates the CSS clip and transform when the view changes. Freeze and export sample the source into a canvas on demand.

`src/geometry.mjs` is the coordinate authority. It calculates the source rectangle, visible page, zoom, and remote-input mapping. tldraw's camera and the background use the same source-space coordinates. Navigation expands beyond a crop without moving the stored annotations. Exports snapshot the background and render ink over the same visible bounds.

`src/inkExport.ts` caches input bounds for ordinary freehand strokes. The renderer omits distant standalone ink before SVG export, with extra space around the selection for stroke width and antialiasing. Text, frames, and transformed or nested strokes follow the standard tldraw export path.

An export can reuse one bounded annotation layer when its crop, shape and binding records, theme, and fonts match. Media and embeds render on each export. The renderer samples the live background independently every time.

The renderer transfers the composited bitmap to a dedicated PNG worker. On desktop, Save opens the file picker while the worker encodes the image. An unchanged frozen frame, pasted screenshot, or whiteboard with only freehand ink can reuse its last PNG. The main process reuses validation only for byte-identical data. Both caches hold one PNG of at most 8 MB. The validated PNG is written to the path selected in the dialog.

`src/useViewGestures.ts` reserves touch for view navigation. Pen/mouse input remains available to tldraw or explicit source control. UI controls are excluded from gestures.

Navigation applies gesture samples in order and batches camera updates by animation frame. Starting a pen or mouse action commits any pending view first so hit testing and the live picture share the same coordinates.

## Native boundaries

`electron/main.cjs` owns screen selection, capture permissions, window controls, and clipboard/file operations. The renderer is sandboxed with Node integration disabled and context isolation enabled. IPC is exposed through a narrow preload interface; privileged handlers verify the main frame. New windows and renderer navigation are blocked.

The region picker is a preloaded transparent window placed over the target monitor. It passes normalized drag bounds to the main process. The main process starts looking up monitor IDs when the picker opens and caches them until the display configuration changes. If the shortcut is used during launch, the main process holds the approved selection until the editor has registered its capture listener. The video stream starts after the user selects a region and the picker hides.

Selecting a new region on the monitor already playing in the editor reuses the live stream when the verified monitor source is still current. Selecting a different monitor or reselecting after a display change requests a new stream.

The screen and window chooser shows names before thumbnails. On Windows, the helper records the titles and owning process and thread of offered windows while the list opens. Selecting a recent entry verifies the same information for that window before using its capture source. Changed or closed windows require a fresh choice. When the helper cannot establish an identity or the entry is older than ten seconds, the main process looks up the source again through Electron.

`electron/input.cjs` starts the precompiled Windows helper when the user opens the chooser or enables source control. Development and packaging build the helper from `InputBridge.cs` before launch. Pointer and keyboard forwarding requires explicit source control. Crop/zoom mapping is resolved before forwarding. Queued events are discarded when their control session ends. The helper releases held mouse buttons when control stops or stdin closes.

When the helper is busy, pending consecutive hover samples share one queue entry containing the latest position. Drag samples, button transitions, scroll events, and keystrokes keep their order.

Native Windows message forwarding is not a general remote-control solution. Scrolling and application compatibility remain limitations. No global input hooks, mouse-pointer warping, or security-prompt control are implemented.

## Packaging and licensing

Vite writes `dist/runtime.json` from `LIVE_CANVAS_HOST`. Electron serves those bundled files over the local `live-canvas` scheme. The hostname must match the builder's tldraw license. The public default is a placeholder local hostname; no maintainer key is shipped.

Packaging stages fresh renderer and Electron directories before building an installer. It excludes developer environment files and old build output. Installed production apps ignore the development-server override.

## Storage and network

Screen frames and annotation state are in memory. Preferences remember display/fullscreen choices. PNG files are saved only through the user's save action; clipboard copy is explicit. Sessions are not persisted.

There is no app-owned upload, chat submission, or analytics backend. Dependency licensing behavior remains unchanged; see the tldraw documentation, especially for trial licenses. Fonts, icons, and translations ship with the renderer and their URLs resolve to the app's local origin.
