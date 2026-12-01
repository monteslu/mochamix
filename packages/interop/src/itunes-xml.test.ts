import { describe, it, expect } from 'vitest';
import { parseItunesXml, parsePlist } from './itunes-xml.js';

const FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Major Version</key><integer>1</integer>
	<key>Music Folder</key><string>file://localhost/Users/dj/Music/Music/Media/</string>
	<key>Tracks</key>
	<dict>
		<key>201</key>
		<dict>
			<key>Track ID</key><integer>201</integer>
			<key>Name</key><string>Rock &#38; Roll</string>
			<key>Artist</key><string>Band</string>
			<key>Album</key><string>LP</string>
			<key>Genre</key><string>Rock</string>
			<key>Total Time</key><integer>215000</integer>
			<key>Year</key><integer>1985</integer>
			<key>BPM</key><integer>118</integer>
			<key>Date Added</key><date>2019-03-04T05:06:07Z</date>
			<key>Bit Rate</key><integer>256</integer>
			<key>Sample Rate</key><integer>44100</integer>
			<key>Comments</key><string>&lt;fav&gt;</string>
			<key>Play Count</key><integer>3</integer>
			<key>Rating</key><integer>80</integer>
			<key>Location</key><string>file://localhost/Users/dj/Music/Band/Rock%20&#38;%20Roll.m4a</string>
		</dict>
		<key>202</key>
		<dict>
			<key>Track ID</key><integer>202</integer>
			<key>Name</key><string>Computed</string>
			<key>Rating</key><integer>60</integer>
			<key>Rating Computed</key><true/>
			<key>Location</key><string>file://localhost/C:/Users/dj/Music/x%C3%A9.mp3</string>
		</dict>
		<key>203</key>
		<dict>
			<key>Track ID</key><integer>203</integer>
			<key>Name</key><string>Stream</string>
			<key>Track Type</key><string>URL</string>
			<key>Location</key><string>http://radio.example/stream</string>
		</dict>
		<key>204</key>
		<dict>
			<key>Track ID</key><integer>204</integer>
			<key>Name</key><string>Cloud only</string>
		</dict>
	</dict>
	<key>Playlists</key>
	<array>
		<dict>
			<key>Name</key><string>Library</string>
			<key>Master</key><true/>
			<key>Playlist Persistent ID</key><string>0000000000000001</string>
			<key>Playlist Items</key>
			<array>
				<dict><key>Track ID</key><integer>201</integer></dict>
			</array>
		</dict>
		<dict>
			<key>Name</key><string>Music</string>
			<key>Distinguished Kind</key><integer>4</integer>
			<key>Playlist Persistent ID</key><string>0000000000000002</string>
			<key>Playlist Items</key>
			<array><dict><key>Track ID</key><integer>201</integer></dict></array>
		</dict>
		<dict>
			<key>Name</key><string>DJ</string>
			<key>Folder</key><true/>
			<key>Playlist Persistent ID</key><string>AAAA</string>
		</dict>
		<dict>
			<key>Name</key><string>Warmup</string>
			<key>Folder</key><true/>
			<key>Playlist Persistent ID</key><string>BBBB</string>
			<key>Parent Persistent ID</key><string>AAAA</string>
		</dict>
		<dict>
			<key>Name</key><string>Opening Set</string>
			<key>Playlist Persistent ID</key><string>CCCC</string>
			<key>Parent Persistent ID</key><string>BBBB</string>
			<key>All Items</key><true/>
			<key>Playlist Items</key>
			<array>
				<dict><key>Track ID</key><integer>202</integer></dict>
				<dict><key>Track ID</key><integer>203</integer></dict>
				<dict><key>Track ID</key><integer>201</integer></dict>
			</array>
		</dict>
		<dict>
			<key>Name</key><string>Empty</string>
			<key>Playlist Persistent ID</key><string>DDDD</string>
		</dict>
	</array>
</dict>
</plist>
`;

describe('iTunes / Apple Music XML', () => {
  const lib = parseItunesXml(FIXTURE);

  it('parses file tracks and skips non-file entries', () => {
    expect(lib.tracks).toHaveLength(2);
    expect(lib.tracks[0]).toEqual({
      location: '/Users/dj/Music/Band/Rock & Roll.m4a',
      title: 'Rock & Roll',
      artist: 'Band',
      album: 'LP',
      genre: 'Rock',
      comment: '<fav>',
      year: 1985,
      bpm: 118,
      rating: 4,
      playCount: 3,
      dateAdded: '2019-03-04T05:06:07.000Z',
      durationSec: 215,
      sampleRate: 44100,
      bitrate: 256,
      cues: [],
    });
  });

  it('ignores computed ratings and decodes Windows URLs', () => {
    expect(lib.tracks[1]).toEqual({
      location: 'C:/Users/dj/Music/xé.mp3',
      title: 'Computed',
      cues: [],
    });
  });

  it('skips master/distinguished playlists and folders, builds folder paths', () => {
    expect(lib.playlists).toEqual([
      {
        name: 'Opening Set',
        path: ['DJ', 'Warmup'],
        kind: 'playlist',
        trackLocations: ['C:/Users/dj/Music/xé.mp3', '/Users/dj/Music/Band/Rock & Roll.m4a'],
      },
      { name: 'Empty', path: [], kind: 'playlist', trackLocations: [] },
    ]);
  });

  it('parses generic plist values', () => {
    const v = parsePlist(
      '<plist><dict><key>a</key><real>1.5</real><key>b</key><false/><key>c</key><data>AQID</data><key>d</key><array><string>x</string></array></dict></plist>',
    );
    expect(v).toEqual({ a: 1.5, b: false, c: Uint8Array.of(1, 2, 3), d: ['x'] });
  });

  it('rejects a non-dict plist', () => {
    expect(() => parseItunesXml('<plist><array/></plist>')).toThrow();
  });
});
