/**
 * Preload — the contextIsolated bridge. Exposes a minimal, typed surface to the
 * renderer for loading track bytes from disk. This is a .cts (CommonJS) file
 * because Electron preload runs in a CJS context; we use require() accordingly.
 */

import electron = require('electron');
import type { DjApi } from '../shared/ipc.js';

const api: DjApi = {
  liveLink:request=>electron.ipcRenderer.invoke('liveLink',request),
  gig:request=>electron.ipcRenderer.invoke('gig',request),
  booth: (command)=>electron.ipcRenderer.invoke("booth",command),
  openTrack: () => electron.ipcRenderer.invoke('dialog:openTrack'),
  readTrack: (path: string) => electron.ipcRenderer.invoke('track:read', path),

  libraryQuery: (q) => electron.ipcRenderer.invoke('library:query', q),
  libraryCount: (search) => electron.ipcRenderer.invoke('library:count', search),
  librarySetSampleRate: (rate: number) => electron.ipcRenderer.send('library:sampleRate', rate),
  libraryScan: () => electron.ipcRenderer.invoke('library:scan'),
  librarySync: () => electron.ipcRenderer.invoke('library:sync'),
  libraryDirectories: () => electron.ipcRenderer.invoke('library:directories'),
  libraryAddDirectory: () => electron.ipcRenderer.invoke('library:addDirectory'),
  libraryRemoveDirectory: (dir) => electron.ipcRenderer.invoke('library:removeDirectory', dir),
  mcpSettings: (change) => electron.ipcRenderer.invoke('mcp:settings', change),
  settingsGet: (key) => electron.ipcRenderer.invoke('settings:get', key),
  settingsSet: (key, value) => electron.ipcRenderer.invoke('settings:set', key, value),
  // Visual displays: open a popup display window; producer sends frames; display receives.
  displayOpen: () => electron.ipcRenderer.invoke('display:open'),
  displaySend: (frame) => electron.ipcRenderer.send('display:frame', frame),
  onDisplayFrame: (cb) => {
    const listener = (_e: unknown, frame: unknown) => cb(frame as never);
    electron.ipcRenderer.on('display:frame', listener);
    return () => electron.ipcRenderer.removeListener('display:frame', listener);
  },
  // Stem model: ensure the htdemucs model is downloaded (with progress) before generating.
  ensureStemModel: () => electron.ipcRenderer.invoke('stems:ensureModel'),
  onStemModelProgress: (cb) => {
    const listener = (_e: unknown, p: { received: number; total: number }) => cb(p);
    electron.ipcRenderer.on('stems:modelProgress', listener);
    return () => electron.ipcRenderer.removeListener('stems:modelProgress', listener);
  },
  controllersList: () => electron.ipcRenderer.invoke('controllers:list'),
  controllersReadFile: (filename) => electron.ipcRenderer.invoke('controllers:readFile', filename),
  userControllersList: () => electron.ipcRenderer.invoke('userControllers:list'),
  userControllersRead: (filename) => electron.ipcRenderer.invoke('userControllers:read', filename),
  userControllersSave: (filename, content) =>
    electron.ipcRenderer.invoke('userControllers:save', filename, content),
  userControllersDelete: (filename) => electron.ipcRenderer.invoke('userControllers:delete', filename),
  controllerConfigGet: () => electron.ipcRenderer.invoke('controllerConfig:get'),
  controllerConfigSet: (config) => electron.ipcRenderer.invoke('controllerConfig:set', config),
  onScanProgress: (cb) => {
    const listener = (_e: unknown, p: unknown) => cb(p as never);
    electron.ipcRenderer.on('library:scanProgress', listener);
    return () => electron.ipcRenderer.removeListener('library:scanProgress', listener);
  },
  readTrackById: (id, preferOriginal) =>
    electron.ipcRenderer.invoke('library:readTrackById', id, preferOriginal),
  librarySetAnalysis: (id, a) => electron.ipcRenderer.invoke('library:setAnalysis', id, a),
  libraryWaveform: (id) => electron.ipcRenderer.invoke('library:waveform', id),
  libraryDownbeats: (id) => electron.ipcRenderer.invoke('library:downbeats', id),
  libraryGetCues: (id) => electron.ipcRenderer.invoke('library:getCues', id),
  librarySetCues: (id, cues) => electron.ipcRenderer.invoke('library:setCues', id, cues),
  libraryStemWaveforms: (id) => electron.ipcRenderer.invoke('library:stemWaveforms', id),
  librarySetStemWaveforms: (id, blob) => electron.ipcRenderer.invoke('library:setStemWaveforms', id, blob),
  libraryStemsNeedingWaveforms: (limit) =>
    electron.ipcRenderer.invoke('library:stemsNeedingWaveforms', limit),
  libraryUnanalyzed: (limit) => electron.ipcRenderer.invoke('library:unanalyzed', limit),
  libraryReanalyzeAll: () => electron.ipcRenderer.invoke('library:reanalyzeAll'),
  libraryStemless: (limit) => electron.ipcRenderer.invoke('library:stemless', limit),
  // playlists
  libraryPlaylists: () => electron.ipcRenderer.invoke('library:playlists'),
  libraryPlaylistTracks: (id) => electron.ipcRenderer.invoke('library:playlistTracks', id),
  libraryCreatePlaylist: (name) => electron.ipcRenderer.invoke('library:createPlaylist', name),
  libraryAddToPlaylist: (plId, trackId) =>
    electron.ipcRenderer.invoke('library:addToPlaylist', plId, trackId),
  libraryRemoveFromPlaylist: (plId, trackId) =>
    electron.ipcRenderer.invoke('library:removeFromPlaylist', plId, trackId),
  libraryRenamePlaylist: (plId, name) => electron.ipcRenderer.invoke('library:renamePlaylist', plId, name),
  libraryDeletePlaylist: (plId) => electron.ipcRenderer.invoke('library:deletePlaylist', plId),
  libraryCrates: () => electron.ipcRenderer.invoke('library:crates'),
  libraryCrateTracks: (id) => electron.ipcRenderer.invoke('library:crateTracks', id),
  libraryCreateCrate: (name) => electron.ipcRenderer.invoke('library:createCrate', name),
  libraryAddToCrate: (c, t) => electron.ipcRenderer.invoke('library:addToCrate', c, t),
  libraryRemoveFromCrate: (c, t) => electron.ipcRenderer.invoke('library:removeFromCrate', c, t),
  libraryRenameCrate: (c, name) => electron.ipcRenderer.invoke('library:renameCrate', c, name),
  libraryDeleteCrate: (c) => electron.ipcRenderer.invoke('library:deleteCrate', c),
  libraryCratesForTrack: (t) => electron.ipcRenderer.invoke('library:cratesForTrack', t),
  libraryHistory: () => electron.ipcRenderer.invoke('library:history'),
  drivesList: () => electron.ipcRenderer.invoke('drives:list'),
  prepareTrack: (id, rate, request) => electron.ipcRenderer.invoke('library:prepare', id, rate, request),
  libraryLyrics: (id) => electron.ipcRenderer.invoke('library:lyrics', id),
  librarySetLyrics: (id, l) => electron.ipcRenderer.invoke('library:setLyrics', id, l),
  linkEnable: (on, bpm) => electron.ipcRenderer.invoke('link:enable', on, bpm),
  linkSetTempo: (bpm) => electron.ipcRenderer.invoke('link:setTempo', bpm),
  linkState: () => electron.ipcRenderer.invoke('link:state'),
  onLinkState: (cb) => {
    const listener = (_e: unknown, s: unknown) => cb(s as never);
    electron.ipcRenderer.on('link:state', listener);
    return () => electron.ipcRenderer.removeListener('link:state', listener);
  },
  broadcastStart: (cfg) => electron.ipcRenderer.invoke('broadcast:start', cfg),
  broadcastStop: () => electron.ipcRenderer.invoke('broadcast:stop'),
  broadcastChunk: (chunk) => electron.ipcRenderer.send('broadcast:chunk', chunk),
  onBroadcastStatus: (cb) => {
    const listener = (_e: unknown, s: unknown) => cb(s as never);
    electron.ipcRenderer.on('broadcast:status', listener);
    return () => electron.ipcRenderer.removeListener('broadcast:status', listener);
  },
  libraryMissing: () => electron.ipcRenderer.invoke('library:missing'),
  librarySuggest: (id, limit) => electron.ipcRenderer.invoke('library:suggest', id, limit),
  libraryPlanSet: (src, name) => electron.ipcRenderer.invoke('library:planSet', src, name),
  libraryRelinkFolder: () => electron.ipcRenderer.invoke('library:relinkFolder'),
  libraryDuplicates: () => electron.ipcRenderer.invoke('library:duplicates'),
  libraryWriteTrackFile: (id, bytes) => electron.ipcRenderer.invoke('library:writeTrackFile', id, bytes),
  libraryImportFile: (sr) => electron.ipcRenderer.invoke('library:importFile', sr),
  libraryExportFile: (fmt, sr, scope) => electron.ipcRenderer.invoke('library:exportFile', fmt, sr, scope),
  onDrivesChanged: (cb) => {
    const listener = (_e: unknown, d: unknown) => cb(d as never);
    electron.ipcRenderer.on('drives:changed', listener);
    return () => electron.ipcRenderer.removeListener('drives:changed', listener);
  },
  driveImport: (root, sampleRate) => electron.ipcRenderer.invoke('drives:import', root, sampleRate),
  libraryUpdateTrack: (id, patch) => electron.ipcRenderer.invoke('library:updateTrack', id, patch),
  libraryIncrementPlay: (id) => electron.ipcRenderer.invoke('library:incrementPlay', id),
  saveStems: (id, data) => electron.ipcRenderer.invoke('stems:save', id, data),
  saveRecording: (bytes, ext, cue) => electron.ipcRenderer.invoke('recording:save', bytes, ext, cue),
  trackCover: (path) => electron.ipcRenderer.invoke('track:cover', path),
};

electron.contextBridge.exposeInMainWorld('dj', api);
