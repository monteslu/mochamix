# Studio

Open **Studio** in the top bar. The browser and Electron share the player, editor, sampler, automation and compositor. Closing the panel stops headphone previews. Deck playback, automation, sequencing, recording and active outputs continue. Use **Show** to stop outputs. The top bar indicates active Studio network or video sessions.

## First rehearsal

1. In **Collection**, filter the library by text, tempo, rating, stem availability or a playlist. Use slow, mid or fast as tempo tags. Name a rule with a path such as Night / Opening, choose a color and save. Use the star for shortcuts. Pin one set of results while searching another.
2. Send tracks to A and B. Use the PFL button to audition an excerpt. Set a dedicated headphone route in Preferences first. Verify the physical headphones are isolated before performing. Different software device IDs can identify the same physical interface.
3. In **Prepare**, click or drag on each waveform to set an exit and entry in seconds. The pink lane shows vocal level on loaded stem files. Set the overlap and rehearse through PFL. This preview uses linear level changes at original speed. Smart DJ adds tempo and stem processing during live playback. Save the ordered pair for Auto DJ.
4. Detect sections on a gridded track. Select a marker, edit the name and set it again. Lock markers to keep them fixed. Next phrase chooses the next eight-bar boundary. A Jump to an earlier second extends a section once per load. A forward Jump skips material. Saved marker actions require activation each session. Arm once schedules one action. Play uses the opposite deck as its clock. Cancel clears the selected deck's pending action.
5. Use **Perform** to assign a trimmed stem or mix to a pad. Select a pad by pressing its label. Each of four banks has eight active slots and a 16-step pattern. Store bank saves sample audio locally in IndexedDB and Recall bank loads it. The pattern, page and scratch steps are stored separately. Switching banks replaces the active sampler slots. The scratch editor accepts signed rate and duration in milliseconds, with an optional cut, separated by commas.
6. In **Show**, select a short or background set. The scheduled start uses local clock time and requires an open app. Enable smart picks in Auto DJ. Explicit requests take priority. Source filters constrain suggestions. A reserve track is an explicit exception. Refill zero keeps a single smart suggestion.
7. In **Easy**, choose beginner controls, audio and MIDI detection, input sends and recording. Assign audio devices in Preferences. An external recording tap is pre-gate. Confirm consent before capturing anyone. The split option saves the complete recording first and then offers PCM files at track changes.

## Desktop integrations

- USB import, export and verification use [rbx-cli 1.13](https://github.com/tainakanchu/rbx-cli/releases/tag/v1.13.0). Install on PATH or set MOCHAMIX_RBX_CLI to the executable. In the Linux x86-64 source checkout, run `scripts/setup-player-linux.sh` after npm install. The helper verifies the archive and installs into the local npm bin directory. Run through npm so the helper is on PATH. Classic import can also use the built-in parser.
- Use an empty staging directory or spare volume. Export results writes one playlist and runs the helper verifier. Check on the target player before relying on the drive. Backup and restore copy PIONEER and Contents, skip links and never format media. Audio stored elsewhere needs a separate backup. Original cue metadata is retained for unchanged imports. Editing cues exports the current playable slots. Use the open JSON format for the richest transfer.
- Browse external library watches a chosen database or XML file while Collection is open. Import only the entries you want to keep. For fingerprints, install FFmpeg with Chromaprint, enter an [AcoustID client key](https://acoustid.org/webservice), and choose Identify. A fingerprint and duration go to AcoustID. Review suggestions before changing library fields.
- LAN requests bind an IPv4 address only after activation. Share the temporary link with guests on a trusted LAN. Requests are rate limited and require host approval. The optional history contains recent titles. Stop the link to end access.
- OSC sends /mochamix with three floats for file BPM, beat phase and crossfader. ArtDMX sends a universe-zero scene to UDP 6454. Enter channel values from 0 through 255 in order. [OS2L](https://os2l.org/) sends beat events to the configured TCP host and port. No discovery is required.
- Radio and video transmission require FFmpeg on PATH. SHOUTcast v1 uses the source port and sends a plaintext password. Use a trusted network. Prefer RTMPS for video. The full destination, including its key, is visible in local FFmpeg process arguments. Secrets are not saved by Studio. Stop streaming explicitly before closing the app.
- The browser can also record WebM video with the master. Use local video files and keep them aligned to deck audio. The video renderer follows the crossfader. Timed captions use seconds followed by text, one entry per line. Reviewing a flagged word changes captions only. Use censor or vocal actions for the audio.

See the [controller inventory](controllers.md) for testing steps and mappings. Labels, gain fallback, cue suggestions and tempo classes are estimates. Confirm before using them live.

## Run a set from Show

Open **Set planner and live direction** in **Studio → Show**. Start with a short preview using tracks that have known durations. For example, enter a club, a crowd that likes disco and funk, 30 minutes, and **Warm up, peak, ease off**. Check the estimated length and track order. **Replace Auto DJ queue** replaces the pending tracks. Start Auto DJ separately when ready.

**Rehearse silently** samples the loaded decks without moving the playheads. Check the entries for silence, peak level and vocal overlap, and compare the eight-bar level changes. The simulation excludes live effects. Leave the creative option off for plain transitions. With it enabled, compatible decks can use rolls, scratches, filters and stem handoffs.

During playback, choose **Working** or **Change it** between blends to rate the playing song and replan. Choose **ease**, **steady** or **build** to change the remaining direction. **Forget set and taste** clears the planner's brief and local preferences. It leaves the queue and separate Cheerion crowd log intact.

### Desktop agent example

Call the MCP tool `director` with this preview request.

```json
{"op":"plan","brief":{"venue":"club","crowd":"disco funk","minutes":30,"curve":["steady","build","ease"],"creative":false}}
```

Review the shortfall in seconds before sending the same brief with `op` set to `queue`. Use `status` for the queue and recovery message, `rehearse` with both decks loaded, or `{"op":"feedback","energy":"ease"}` to redirect the set.

If Cheerion is running with its phone remote, use `liveEdit` with `{"op":"connect"}`, check the project, then request an edit such as `{"op":"edit","bpm":124,"bars":8,"deck":2}`. A task ID means rendering has started. Check the delivery status before requesting another edit. Use `{"op":"disconnect"}` to end the link. Keep the phone URL private.

### Rehearsal and shared preferences

**Rehearse silently** ranks entries from the loaded audio. The score estimates peak risk, silence, vocal overlap, relative level and distance from an eight-bar boundary where the grid is usable. **Review transitions** shows up to 100 rehearsal estimates from completed smart blends in the current run. Check the actual recording separately. Creative stem mashups require compatible detected keys.

Rehearsal takes the current channel trims, faders, mutes, crossfader routing, curve and reverse switch into account. A center dip means the middle fifth of the blend falls more than 3 dB below the quieter endpoint. Check the curve and listen for cancellation. A routing warning means a channel is effectively silent at its end of the fade. A muted channel does not make Auto DJ discard a track as silent.

The director returns `dipDb`, `blocked` and an optional `trimDb` recommendation for each entry. The suggested adjustment is relative to the incoming gain, limited to 6 dB either way. It never moves the knob. The calculation samples decoded audio and cannot predict every transient, time-stretch artifact, EQ move, stem mute, effect or limiter response.

Connect Cheerion to use its phone preferences on the next plan. Funk and disco tags favor funk requests. Variation discourages repeating an artist, bass preference increases the weight of compatible keys, and drop preference favors higher tempos during builds. Disconnect to stop using the shared settings. Local DJ ratings are separate.

### Render an offline set

From `apps/desktop` with the workspace dependencies and FFmpeg installed, prepare a JSON manifest alongside the WAVs. Use full 192-bar, 4/4 club arrangements with 16-bar drum handles at the stated tempo. Here is a two-track example.

```json
{
  "brief": {"venue":"club","crowd":"funk","curve":["steady","build"],"creative":true,"minutes":12.2666666667},
  "songs":[
    {"file":"first.wav","title":"First","artist":"A","bpm":120,"key":"Cm"},
    {"file":"second.wav","title":"Second","artist":"B","bpm":120,"key":"Gm"}
  ]
}
```

```sh
node scripts/club-set.mjs manifest.json rehearsal
node scripts/check-set.mjs rehearsal
node scripts/review-set.mjs rehearsal
```

Choose a new output directory. The renderer uses two to fifteen tracks, preserves the planned opener, and minimizes tempo jumps and key conflicts over the remaining order. It times the drum overlaps in eight or sixteen bars. The vocal passages keep their original speed. If the target duration cannot fit the handles, change the requested minutes or the selection. Creative mode adds short rolls and scratches.

The output includes a 256 kbps MP3 and a transition log. The recording check decodes the MP3, verifies frame count and reports sample clipping, silence, level changes and midpoint dips. Open `Listen.html` alongside the audio. Use the buttons to jump to blends and compare the four bars on each side of a drop. Export notes to keep a copy outside the browser. This offline renderer runs independently of the live deck transports.

### Using a Cheerion Stem MP4

Load the five-track file directly. On a fresh load the web and desktop decks can read its constant 4/4 grid and section names. The first downbeat is measured in decoded seconds, including encoder delay. Keep any saved grid edits and section markers you prefer. Smart DJ tries the first downbeat and snaps automatic entry candidates to nearby beats when both decks have compatible fixed grids. A saved pair keeps its exact entry point. Variable tempo tracks continue to use their own timing.
