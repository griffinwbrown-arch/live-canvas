# Building Live Canvas

## Local development

Use Windows, Node.js 22.12 or newer, and pnpm 11.19.0. Install dependencies with `pnpm install --frozen-lockfile`, then run `pnpm dev`. Local development does not require a tldraw production key.

`pnpm dev`, `pnpm start`, and `pnpm package:win` compile the native input helper with the Windows .NET Framework C# compiler. The build reuses the executable in `packaging/input/` until the helper source or build script changes. The installed app ships the precompiled helper.

After installing dependencies, the optional `Launch Live Canvas.vbs` launcher starts the development app without a terminal window.

## Windows executable

Production builds require your own valid tldraw license, appropriate to your usage and app hostname. See [tldraw's licensing documentation](https://tldraw.dev/community/license).

```powershell
Copy-Item .env.example .env.local
# Edit .env.local with your license key and a hostname covered by that license.
pnpm package:win
```

Set `VITE_TLDRAW_LICENSE_KEY` and `LIVE_CANVAS_HOST` in `.env.local`. The hostname becomes a local `live-canvas://.../` origin served from bundled files; it does not deploy a website. Ask tldraw about the appropriate license for your desktop distribution. Keep the SDK's license enforcement and required attribution intact.

The installer appears under `release/`. Build output, installers, and `.env.local` are ignored by Git. A frontend license key is embedded in your built app; packaging does not conceal it. No maintainer key or prelicensed installer is included in this repository.

## Checks

```powershell
pnpm check             # formatting, TypeScript, geometry and configuration tests
pnpm build             # production renderer
pnpm test:ui           # Windows UI tests with a synthetic source
pnpm test:overlay      # native capture overlay; may briefly show your desktop locally
pnpm test:pointer      # native click, drag, wheel, and typing in a Windows fixture
pnpm test:packaged     # requires a packaged app and a valid production license
pnpm demo:chrome      # refresh toolbar and attribution assets for the demos
```

Run Electron integration suites sequentially; they share a separate test profile. CI checks formatting, types, unit tests, and the renderer build. Physical input devices and meeting-app compatibility need separate testing.

Run `node scripts/benchmark.mjs` to measure development startup, synthetic 4K capture, five-second mirroring samples, and export with eight pen strokes. Pass the path to a separate checkout with its dependencies installed to run the same workload on a baseline. The export timing includes renderer work, Electron IPC, and writing PNGs into `test-results`. The benchmark replaces the file picker so that measurements exclude user interaction with it.

Run `node scripts/benchmark-startup.mjs` to measure development startup from starting Vite to the editor accepting input. It verifies a pen stroke after the canvas mounts and reports the number and decoded size of the JavaScript requests made before that point. Each of three trials starts with an isolated, empty Vite dependency cache and repeats with that cache populated. The optional path to a baseline checkout works here too.

Run `node scripts/benchmark-early-capture.mjs` on Windows to measure a region selected as soon as the native picker opens during startup. Each launch uses an empty Vite dependency cache. The script reports when the media request starts, when the stream arrives, when the first frame appears, and when the drawing tools are ready. It accepts an optional checkout path.

Set `$env:LIVE_CANVAS_PROFILE_EXPORT = '1'` to measure composition, encoding, and native PNG validation without the five-second mirroring samples.

Set `$env:LIVE_CANVAS_STATIC_EXPORT = '1'` to measure the first and next five PNG saves of the same frozen frame. The benchmark checks exact PNG bytes across saves and counts repeated encoding and validation when profiling is also enabled.

Set `$env:LIVE_CANVAS_OFFSCREEN_EXPORT = '1'` to add a pen stroke outside the export bounds before each repeat save of a frozen 4K source.

Set `$env:LIVE_CANVAS_HIDDEN_EXPORT = '1'` to run three full PNG saves while the native editor window is hidden. The benchmark reports the time to request the save dialog and the time through the disk write separately. Save-dialog estimates below 2 ms fall within the resolution of the cross-process clock measurement.

Run `node scripts/benchmark-desktop.mjs` to compare region picker visibility, screenshot paste time, and when the first source becomes selectable in a 24-window chooser. The optional checkout path works the same way. The script supplies a generated 4K thumbnail to region pickers that request one, dismisses the picker without starting a stream, and stubs the clipboard and source list with synthetic fixtures.

Run `node scripts/benchmark-capture.mjs` on Windows to compare native region capture latency, with the same optional checkout path. It places a generated fixture over the primary display and alternates two regions. It measures picker visibility and how long it takes the editor to apply the view after each selection. It reports the first run and the median of the next five, including monitor lookup and the time to start any new video stream. The script does not save capture frames.

Run `node scripts/benchmark-window-capture.mjs` on Windows to compare native window switching, with the same optional checkout path. It alternates two generated windows, checks the captured color, and measures time from clicking a source to requesting the stream and getting its first playable frame. It also checks how the chooser handles a replaced list and windows that were renamed or closed. It saves no capture frames.

Run `node scripts/benchmark-ink.mjs` to time small PNG snips from a synthetic board with 3,600 offscreen strokes and seven nearby annotations. The optional checkout path works here too. The runner reports repeated snips, ink lookup and rendering, and four distinct snips from an empty area. It compares the resulting pixels with exports that pass every shape to the SVG renderer. It checks mixed annotations, labeled frames, and changes to the video, ink, and crop. The PNGs go into `test-results`.

Run `node scripts/benchmark-ink-edits.mjs . 2400 360` to time visible and offscreen edits on a board with 2,400 freehand strokes and 360 points per stroke. The runner compares visible edits pixel for pixel with the full exporter, checks exact PNG reuse after offscreen edits, erases, or Undo, and counts encodes and clipboard transfer bytes. Set `$env:LIVE_CANVAS_PROFILE_INK_EDITS = '1'` to report stage timings.

Set `$env:LIVE_CANVAS_DISTINCT_PRESSURE = '1'` to vary the shape and pressure of each stroke and let the editor paint the board before timing the first export.

Run `node scripts/benchmark-pointer.mjs` to time first-time and repeat pointer-control activation in five Electron launches. It selects a synthetic window and measures the renderer-to-helper request. The script accepts the optional checkout path and sends no mouse or keyboard events.

Run `node scripts/benchmark-input-queue.mjs` to count commands and time queue drainage after a simulated delay in source control. It uses a generated video, substitute IPC handlers, and synthetic pointer events. A wheel event holds the queue while hover updates and drag samples accumulate. The runner checks the last hover position and verifies that the three drag samples and scroll events keep their order. Set `$env:LIVE_CANVAS_HOVER_SAMPLES = '120'` for a longer burst.

Run `node scripts/benchmark-navigation.mjs` to measure rapid Ctrl+wheel zoom over generated live video with 256 pen strokes. It counts camera and configuration updates, reports Chromium renderer task time, and verifies the final camera and video transform against the complete input sequence. Pass a separate checkout to compare against a baseline.
