# MochaMix

[![npm](https://img.shields.io/npm/v/mochamix-app)](https://www.npmjs.com/package/mochamix-app)
[![license](https://img.shields.io/npm/l/mochamix-app)](LICENSE)

A modern, open-source, **stem-native DJ application** built entirely in web tech:
Electron + Web Audio + WASM + WebGPU. The performance workflow of apps like VirtualDJ
(live stem mashups, stems-on-pads, beat sync) with the freedom of open source, and free.

[Rehearse a transition](docs/studio.md#rehearsal-and-shared-preferences) before you go live. Check for overlapping vocals, compare entry points and use feedback from Cheerion on your next plan. The desktop source build also includes [offline set review tools](docs/studio.md#render-an-offline-set).

![MochaMix: two decks with live stem pads, beatgrids, EQ/crossfader, and a searchable library](https://raw.githubusercontent.com/monteslu/mochamix/main/mochamix_screenshot.png)

[Plan a set and direct it live](#plan-a-set-and-direct-it-live) · [Studio guide and MCP examples](docs/studio.md#run-a-set-from-show)

## Try it

```bash
npx mochamix-app
```

That's it. `npx` fetches the package and launches the app (it pulls the Electron runtime on
first run, ~majority of the download). To build from source instead, see **[Develop](#develop)**.

> Status: pre-1.0, under active development. Things move fast and may break between versions.

## Features

**Decks & mixing**
- Two decks with scrolling waveforms (frequency-colored, grid-aligned beat + measure markers)
- Play / cue (CDJ-style), tempo fader + pitch bend, **keylock** (independent tempo/pitch)
- 3-band EQ + per-deck QuickEffect filter, crossfader, VU meters
- **BPM / beatgrid analysis**; editable BPM (double / halve / lock)
- **Beat sync** + **Smart Fader**: the crossfader blends the two decks' *tempo*, not just
  volume, so a track pitches from its BPM toward the other deck's as you fade across

**Stems (the headline)**
- **In-browser WebGPU stem separation**: generate a 4-stem (`drums / bass / other / vocals`)
  `.stem.mp4` on the GPU, then mix each stem independently per deck for live mashups.
  Separation is a heavy GPU/ML job that taxes the whole machine while it runs, so generate
  stems ahead of your set; once made they're saved and load instantly. Playback/mixing itself
  is light and stays smooth.
- **Stems on performance pads**: a switchable pad grid (Hot Cue / Beat Loop / Beat Jump /
  **Stems**). Stems mode puts the 4 stems on colored pads (tap = mute, shift = solo) plus
  one-press combos: drums-only, drumless, instrumental, acapella.

**Library**
- SQLite library: scan folders, search, browse, double-click / drag to load a deck
- Resizable + persisted columns; per-track waveform thumbnails

**Controllers**
- **Mixxx-compatible controller host**: implements the Mixxx `engine` / `midi` scripting API
  and parses `.midi.xml` mappings, so stock Mixxx controller mappings run nearly unchanged.
  Hundreds of mappings ship in the box (Pioneer DDJ, Numark, Traktor, Hercules, Reloop, …)

**Effects**
- Filter, echo, reverb, distortion, bitcrusher

**Look & feel**
- Selectable color themes (Mocha / Nightclub / Graphite / Daylight) in
  Preferences → Appearance; fluid UI that scales to the window

## Auto DJ and Smart DJ

Open **Auto DJ** in the library. Add songs from their context menu for a manual set.
Enable **Smart DJ** to play requests first, then select unplayed tracks from the library.
**Ease**, **Hold** and **Build** bias the next tempo down, level or up. **More like this**
favors matches to the current song until cleared. Skip passes over a suggestion for this
session. This works locally in the browser and desktop app without MCP.

The first two decks handle transitions. When tempos are close and the DJ has left the
pitch controls free, Smart DJ can glide between tempos using measured downbeats. With
two prepared stem tracks it swaps bass and checks for overlapping vocals. Otherwise it
uses the low EQ. A negative transition time inserts a pause.

## Moving a library

Use **import / export** in the library. Desktop imports reference the original files.
Keep external media mounted for playback. Reimporting a matching playlist replaces its
contents, and imported cues can replace existing deck cues. Back up your library first.

| Input | What transfers |
|---|---|
| rekordbox XML, classic rekordbox USB on desktop, Traktor NML | Tracks, playlists, supported cues, loops and initial grid |
| VirtualDJ database XML | Local tracks, cue and loop points, tempo and initial grid. Bring playlists separately as M3U. |
| Serato database V2 and .crate | Tracks and crate membership. Use desktop folder scanning for embedded Markers2 and BeatGrid tags. |
| Apple Music or iTunes library XML | Local track references and playlists |
| Mixxx SQLite on desktop | Tracks, visible playlists, crates and supported cue and loop positions |
| Engine DJ Database2/m.db on desktop | Track metadata, BPM and ordered playlists. Compressed cues and grids are not decoded. |
| M3U, M3U8, CSV and MochaMix Open Library JSON | Playlist or library data according to format |

The browser matches filenames against audio already in the session. Add audio first and
avoid duplicate names. Download a library file before reloading. Both builds export
MochaMix JSON, rekordbox XML, Traktor NML, M3U and CSV. Browser exports use filenames
because browsers withhold original filesystem paths. Relinking may be needed on desktop.

The earliest memory cue becomes the load cue when none is specified. Other memory points,
unnumbered loops and collisions use spare pads, up to 36 total. Imports use the initial
grid anchor and BPM. OneLibrary and standalone player USB writing remain unsupported.

## Let an agent DJ on desktop

Open **Preferences → Agent (MCP)**, choose a port and enable the server. Copy the displayed
URL into a local agent that supports Streamable HTTP. The default URL is
`http://127.0.0.1:47820/mcp`. Ask the agent to call `status` first. The desktop server
starts disabled, saves your choice and accepts local connections without a login.
Only enable it with trusted local software. A process with access can change live audio,
manage library data, start recordings and control routed equipment. The browser demo
does not run a server. For automated sessions, setting `MOCHAMIX_MCP_PORT` starts the
listener on that port at launch, overriding saved preferences.

Use **🤖 DJ notes** in the toolbar to set a crowd brief and add feedback. Each note
includes the time and the tracks loaded on the decks. The brief and last 20 notes live
in memory until you clear them or close the app. An external agent must call
`audience` with `{"op":"read"}` to receive them. They may then be included in your agent's
conversation. Entering a note alone does not change playback.

Example instructions for a connected agent

> Read my crowd brief, the last three notes and the current decks before each selection.
> Start with disco and funk around 115 BPM. Suggest two options, avoid repeats from this
> session and explain the blend. Wait for my go-ahead before playing. Load a stopped
> deck and check the transition. If a cue is missing, leave the current mix alone.
> Keep checking the audience tool between tracks. Do not record or broadcast.

| Tool | Example arguments | What it does |
| --- | --- | --- |
| `status` | `{}` | Deck titles, loaded cues, levels, playback time left, tempo, slip, loops, stems and recording |
| `mixWindow` | `{"deck":1,"bars":4}` | Upcoming labeled cues, outro and track end, with time to start a four-bar fade at the current speed. Refresh before mixing. Countdowns pause during loops, reverse, scratching or vinyl control. Variable-tempo tracks omit bar predictions. |
| `lists` | `{"op":"history"}` | Recent sessions. Use a session ID with `tracks` as a playlist ID. |
| `suggest` | `{"trackId":42,"limit":3}` | Ranked library choices with reasons |
| `autodj` | `{"op":"replace","trackIds":[42,17]}` | Replace upcoming selections with library IDs |
| `mix` | `{"op":"check","from":1,"to":2,"bars":8,"cue":1}` | Read readiness, issues and warnings before calling `transition` with the same parameters |
| `pads` | `{"op":"list","deck":1,"mode":"roll"}` | Pad numbers and actions. Omit mode for available modes. Shift on a hot cue clears it. |
| `pads` | `{"op":"press","deck":1,"mode":"roll","pad":3,"holdMs":250}` | Momentary roll with automatic release |
| `scratch` | `{"op":"baby","deck":1,"repeats":2,"strokeMs":125,"slip":true}` | Forward and reverse strokes with slip return |
| `scratch` | `{"op":"custom","deck":1,"steps":[{"rate":1,"ms":110},{"rate":-1,"ms":110,"cut":true}]}` | Signed platter speed and optional channel cuts. Other actions include `chirp`, `backspin` and `stop`. |
| `stemStatus` | `{}` | Pending, completed and failed jobs from `stems` |
| `stemMix` | `{"op":"set","deck":2,"stem":"vocals","effect":"echo","amount":0.4,"mix":0.25}` | Stem FX, gain and pitch. Also supports solo, restore gains and swap with another stem deck. |
| `fx` | `{"op":"set","unit":1,"slot":1,"effect":"echo","deck":1,"route":true,"enabled":true,"mix":0.2}` | Route and configure a rack effect. Use `catalog` for names. |
| `sampler` | `{"op":"grab","slot":1,"deck":2,"stem":"vocals","bars":1}` | Capture a beat-aligned sample, then use `trigger` or `stop` with the same slot. |
| `control` | `{"op":"describe","group":"[Channel1]","filter":"loop"}` | Inspect the registered controls, descriptions and values. Use `groups` to enumerate groups. |

Use direct controls with care. The registry also contains readouts and persistent
settings. A raw control write bypasses the checks on higher-level tools. Test gestures
with the master down first. Scratch steps run locally with renderer timers, up to
15 seconds per gesture. The built-in crossfader transition uses decks 1 and 2.
Choose the musical entry point yourself. A readiness check cannot guarantee phrasing.
Disabling MCP closes the listener. Playback, Auto DJ and a blend already in progress can
continue. Stop them separately if needed.

## Preparing a track on desktop

Right-click a library row, choose **Info / edit tags**, then **Preview grid, cues and lyrics**.
Preview reads metadata only. For a Cheerion file with a version 1 constant 4/4 grid, the
panel shows the embedded tempo, first downbeat and proposed free pads. Unload the track
before applying or undoing a grid import. A locked grid stays locked and existing pads
are kept. Applying changes the library immediately and leaves the source file untouched.
Undo is available for the last import while its affected values remain unedited.

Lyrics can follow a neighboring LRC file, embedded Loukai karaoke lines with optional
word times, or synced tags. Automatic mode checks those sources in that order. Existing
saved lyrics remain selectable. Changing the source updates a loaded deck immediately.
After changing a file on disk, reload the deck to refresh its cached lyrics.

The MCP tool `prepare` accepts `trackId` and `op`. Start with `preview`. Pass the returned
`token` to `apply`, `undo`, or `lyrics` with a `source` from the preview. Each call returns
the next preview. Refresh after changes to the file, grid, cue slots or source selection.

## How it works

- **Zero heavy lifting in JavaScript.** The real-time resampler and the BPM/beat detector run
  in **WASM + SIMD**; stem separation runs in **WebGPU**. No per-sample JS in the audio path.
- **The control bus is the spine.** Everything binds to `[group], key` controls using
  Mixxx-compatible names, which is what lets the Mixxx controller-mapping ecosystem work here.
- **Mixxx is the reference, not the implementation.** A React + canvas UI, not a port of its skins.

The stem-separation model (htdemucs, ~126 MB) and its WebGPU runtime are **not bundled**; they
download once on first use and are cached locally (`~/.cache/mochamix/`, or the platform
equivalent), so the install stays small and only people who use stems pay for the model.
First stem generation needs an internet connection.

## Develop

### Prerequisites
- **Node ≥ 22** (npm workspaces; tested on Node 22–24).
- **No native build toolchain.** SQLite is pure WASM (`node-sqlite3-wasm`), so no `node-gyp`
  compile, no `electron-rebuild`; the same `.wasm` runs on every OS and Electron/Node ABI.
  No C++ compiler, Python, or Visual Studio Build Tools required.
- **No emcc needed** to run. The DSP WASM (resampler, beat detector) is committed pre-built.
  You only need Emscripten if you change the C sources in `packages/dsp-wasm/csrc/`.

### Clone and run

```bash
git clone git@github.com:monteslu/mochamix.git
cd mochamix
npm install      # installs all workspaces (+ self-heals the Electron binary)
npm run dev      # build renderer/worklet/main → launch
```

The renderer + its workspace packages are bundled from source by Vite/esbuild, so there's no
separate `build:packages` step before `dev`. `npm run dev` is the whole flow.

```bash
npm test         # vitest across all packages (no native rebuild needed)
npm run typecheck   # tsc --build across the monorepo
npm run lint
```

**Linux/Wayland:** handled automatically (`ELECTRON_OZONE_PLATFORM_HINT=auto` in
`scripts/run-electron.mjs`); no flags needed on X11 or Wayland.

> The `dev` / `start` scripts pass `--no-sandbox` (needed in some sandboxed/CI environments).
> On a normal desktop it's harmless; remove it from `apps/desktop/package.json` to keep the
> Chromium sandbox on.

### Layout (npm-workspaces monorepo)

```
apps/desktop/          the Electron app (main + renderer + shared)
packages/
  control-bus/         the spine: a (group,key)->number store + SAB mirror + useControl hook
  audio-engine/        AudioWorklet mixer, decks, scalers (linear + keylock),
                       cue/loop controls, sync engine, Smart Fader, effects
  dsp-wasm/            WASM+SIMD DSP (resampler, beat detector); emcc from csrc/
  analysis/            beatgrid model + BPM detection (Worker)
  codec/               decode (decodeAudioData -> planar SAB)
  waveform/            peak precompute + canvas render + canonical stem palette
  stems/               in-browser WebGPU stem separation (htdemucs) + asset server
  stem-mp4/            4-stem .stem.mp4 mux/demux (NI-Stems layout)
  controller-host/     the Mixxx engine/midi API + .midi.xml parser + MIDI router
  db/                  SQLite library (node-sqlite3-wasm): schema, repos, search parser
  output-bus/          pluggable data-emission bus (audio + metadata -> external displays)
```

## Contributing

Issues and PRs welcome. Run `npm test`, `npm run typecheck`, and `npm run lint` before opening
a PR. The project is pre-1.0, so the architecture is still moving in places, so open an issue to
discuss bigger changes first.

## Credits

Huge thanks to the **[Mixxx](https://mixxx.org) project** and its Development Team. MochaMix's
controller support is built directly on Mixxx: we reuse Mixxx's community-maintained controller
mappings (the `.midi.xml` files + their scripts) and implement the Mixxx `engine`/`midi`
scripting API, so the hundreds of controllers Mixxx supports work in MochaMix too.

- **Supported controllers** → the [Mixxx hardware manual](https://manual.mixxx.org/2.6/en/hardware/manuals#controllers)
- The bundled mappings are licensed under the **GNU GPL** by their respective authors; the GPL
  text ships alongside them (`resources/controllers/MIXXX-LICENSE`).

## License

MochaMix is free software under the **GNU GPL v3.0 or later** (see [LICENSE](LICENSE)). It
builds on GPL components (Rubber Band for keylock, qm-dsp for analysis) and ships the Mixxx
controller mappings under `resources/controllers/`, which are GPL and licensed by their authors
(see `MIXXX-LICENSE` there).

[Studio guide](docs/studio.md) · [Controller inventory](docs/controllers.md)

### Cheerion mixes and crowd ratings

In the desktop app, open **Preferences → Library** and enable **Automatically import finished Cheerion mixes**. MochaMix checks the local Cheerion exports folder every 15 seconds. A completed WAV, MP3 or Stem MP4 mix needs the matching `.mochamix.json` file written by Cheerion. Older files can be imported manually. Turning discovery off leaves imported music in your library.

Open **DJ notes** to rate a library song or choose both decks to rate a transition from one song into another. **Worked** and **Fell flat** save a local rating with track metadata, tempo and time in `~/Music/Cheerion/crowd.jsonl`. The crowd brief and free-text notes remain session-only. You can rate tracks without enabling MCP. Use the same `CHEERION_HOME` in both apps for a custom workspace.

The desktop MCP tool `gig` accepts `status`, `scan` and `rate`. For an explicit host rating, pass `trackId`, optional `fromId`, optional `bpm` and a `rating` of 1 or -1. Cheerion can use this history to plan a separate gig edit.

## Plan a set and direct it live

Open **Studio → Show → Set planner and live direction** in the browser or desktop app. Enter a venue, crowd or genre keywords, duration and energy curve. Preview the running order before queueing it and starting Auto DJ. Estimates use library durations and transition overlap. Tracks without a known duration are skipped. The planner reports a shortfall when the selection runs out.

Give feedback between transitions to replan the remaining time. Song, genre and transition ratings stay local. With two decks loaded, rehearsal checks decoded samples for silence, peaks and overlapping vocals where stems are available. It estimates a crossfade without playing it through your hardware or live effects. Creative transitions are opt-in and can use stem splits, rolls, filters and scratches when the decks allow them.

On desktop, start Cheerion’s phone remote and click **Connect** here. Use the same local Cheerion workspace in both apps. **Request gig edit** asks Cheerion to render the active project with a chosen tempo and drum intro and outro. Auto DJ queues the result. With Auto DJ off, a delivery can load an empty idle deck without starting playback. If the target is occupied, look in the library. The MCP tools are `director` for planning, rehearsal and feedback and `liveEdit` for the Cheerion connection.

For karaoke, enable **Follow live deck lyrics** in Show. The video canvas follows the dominant deck using imported Loukai karaoke metadata or LRC. Word highlighting requires word timings.
