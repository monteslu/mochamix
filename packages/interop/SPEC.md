# MochaMix Open Library format (`mochamix-library`, version 1)

An open, documented JSON file for moving a DJ library between apps: tracks, tempo maps,
cue points (with colors and names), saved loops, intro/outro markers, playlists and crates.
Any app may read or write it; no license or account is needed. MochaMix imports and exports
it next to rekordbox XML, Traktor NML, Serato crates, M3U and CSV.

## File

UTF-8 JSON, conventionally `*.mochamix.json`.

```json
{
  "format": "mochamix-library",
  "version": 1,
  "generator": "MochaMix",
  "created": "2026-12-01T21:00:00.000Z",
  "tracks": [ Track, ... ],
  "playlists": [ Playlist, ... ]
}
```

Readers must reject a `format` other than `mochamix-library` and a `version` greater than
they support, and must ignore unknown fields (new optional fields do not bump the version).

## Units and conventions

- **Time is in seconds** (floating point) from the start of the decoded audio, never in
  samples, so values do not depend on a sample rate.
- **Colors** are integers `0xRRGGBB`.
- **Paths** are absolute. Windows paths use forward slashes (`C:/Music/a.mp3`). A track is
  identified by its `location`; playlists reference tracks by `location`.
- **Keys** are free text as the source wrote them; MochaMix writes Camelot (`8A`) and reads
  Camelot, Open Key (`1m`) and musical (`Am`, `F#m`, `Db`) notation.

## Track

| field | type | notes |
|---|---|---|
| `location` | string | required, absolute path |
| `title`, `artist`, `album`, `genre`, `comment` | string | optional |
| `year` | number | |
| `rating` | number | 0..5 stars |
| `bpm` | number | the grid tempo |
| `key` | string | see conventions |
| `durationSec`, `sampleRate`, `bitrate` (kbps) | number | informational |
| `color` | number | track color, `0xRRGGBB` |
| `firstBeatSec` | number | first downbeat of the grid |
| `beatgrid` | TempoMarker[] | variable tempo maps; `[0].startSec == firstBeatSec` |
| `cues` | Cue[] | required (may be empty) |
| `playCount` | number | |
| `dateAdded` | string | ISO-8601 |

**TempoMarker**: `{ startSec, bpm, meter?: "4/4", beatInBar?: 1 }`; the tempo holds until
the next marker.

**Cue**: `{ kind, index, startSec, endSec?, label?, color? }`

| `kind` | meaning | `index` |
|---|---|---|
| `main` | the load/main cue | -1 |
| `hotcue` | numbered hot cue | 0-based slot |
| `memory` | unnumbered cue point | -1 |
| `loop` | saved loop (`endSec` required) | slot, or -1 for a memory loop |
| `intro` | intro range (`endSec` optional) | -1 |
| `outro` | outro range (`endSec` optional) | -1 |

## Playlist

`{ name, path: string[], trackLocations: string[], kind: "playlist" | "crate" }`. `path` is
the folder nesting from the root (excluding the playlist's own name). A `playlist` is
ordered and may repeat a track; a `crate` is an unordered set.

## Versioning

Version 1 is this document. Additions that old readers can safely ignore stay version 1; a
change that would make old readers misread data increments `version`.
