import { describe, it, expect } from 'vitest';
import { parseXml, escapeXml, decodeEntities, XmlParseError } from './xml.js';
import { fileUrlToPath, pathToFileUrl, basename, stem } from './paths.js';
import { parseKey, keyToTraktorValue, traktorValueToKey, keyToCamelot } from './keys.js';
import {
  secToFrames,
  framesToSec,
  starsToByte,
  byteToStars,
  fmtNum,
  parseHexColor,
  cueTypeToCueKind,
  CUE_KIND_TO_CUE_TYPE,
} from './model.js';

describe('xml', () => {
  it('parses elements, attributes, self-closing tags, text, CDATA and comments', () => {
    const root = parseXml(
      `<?xml version="1.0"?>\n<!DOCTYPE x>\n<!-- c --><a x="1" y='two'><b/><c>t&amp;x<![CDATA[<raw>]]></c></a>`,
    );
    expect(root.name).toBe('a');
    expect(root.attrs).toEqual({ x: '1', y: 'two' });
    expect(root.children.map((c) => c.name)).toEqual(['b', 'c']);
    expect(root.children[1]!.text).toBe('t&x<raw>');
  });

  it('decodes named and numeric entities', () => {
    expect(decodeEntities('&lt;&gt;&quot;&apos;&amp;&#233;&#xE9;&#x1F600;')).toBe(`<>"'&éé😀`);
    expect(decodeEntities('&unknown;')).toBe('&unknown;');
  });

  it('escapes and round-trips special characters through attributes', () => {
    const s = `A & B <"quoted"> 'single'\ttab\nnewline`;
    const root = parseXml(`<a v="${escapeXml(s)}"/>`);
    expect(root.attrs.v).toBe(s);
  });

  it('drops illegal control characters when escaping', () => {
    expect(escapeXml('a\u0001b')).toBe('ab');
  });

  it('throws on mismatched tags', () => {
    expect(() => parseXml('<a><b></a>')).toThrow(XmlParseError);
    expect(() => parseXml('<a>')).toThrow(XmlParseError);
  });
});

describe('paths', () => {
  it('decodes rekordbox/iTunes style URLs', () => {
    expect(fileUrlToPath('file://localhost/Users/me/My%20Music/Caf%C3%A9.mp3')).toBe(
      '/Users/me/My Music/Café.mp3',
    );
    expect(fileUrlToPath('file:///home/me/a.flac')).toBe('/home/me/a.flac');
    expect(fileUrlToPath('file://localhost/C:/Users/me/a%20b.mp3')).toBe('C:/Users/me/a b.mp3');
    expect(fileUrlToPath('file:///D:/x.wav')).toBe('D:/x.wav');
    expect(fileUrlToPath('file://nas/share/x.mp3')).toBe('//nas/share/x.mp3');
  });

  it('tolerates malformed escapes', () => {
    expect(fileUrlToPath('file://localhost/a/100%25%20b%zz.mp3')).toBe('/a/100% b%zz.mp3');
  });

  it('encodes paths to file://localhost URLs', () => {
    expect(pathToFileUrl('/Users/me/My Music/Café #1?.mp3')).toBe(
      'file://localhost/Users/me/My%20Music/Caf%C3%A9%20%231%3F.mp3',
    );
    expect(pathToFileUrl('C:\\Users\\me\\a b.mp3')).toBe('file://localhost/C:/Users/me/a%20b.mp3');
    expect(pathToFileUrl('//nas/share/x y.mp3')).toBe('file://nas/share/x%20y.mp3');
  });

  it('round-trips arbitrary paths', () => {
    for (const p of [
      '/a/b c/d%e.mp3',
      'C:/Música/ñ & ü.flac',
      '/x/日本語/🎵.m4a',
      '/semi;colon/a+b=c.mp3',
    ]) {
      expect(fileUrlToPath(pathToFileUrl(p))).toBe(p);
    }
  });

  it('basename/stem', () => {
    expect(basename('C:\\a\\b.mp3')).toBe('b.mp3');
    expect(stem('/a/b.c.mp3')).toBe('b.c');
  });
});

describe('keys', () => {
  it('parses standard, Camelot and Open Key notation', () => {
    expect(parseKey('Am')).toEqual({ pitch: 9, minor: true });
    expect(parseKey('F#')).toEqual({ pitch: 6, minor: false });
    expect(parseKey('Bb minor')).toEqual({ pitch: 10, minor: true });
    expect(parseKey('8A')).toEqual({ pitch: 9, minor: true });
    expect(parseKey('8B')).toEqual({ pitch: 0, minor: false });
    expect(parseKey('9B')).toEqual({ pitch: 7, minor: false });
    expect(parseKey('1m')).toEqual({ pitch: 9, minor: true });
    expect(parseKey('1d')).toEqual({ pitch: 0, minor: false });
    expect(parseKey('2d')).toEqual({ pitch: 7, minor: false });
    expect(parseKey('nope')).toBeUndefined();
  });

  it('maps Traktor MUSICAL_KEY values', () => {
    expect(keyToTraktorValue('C')).toBe(0);
    expect(keyToTraktorValue('Am')).toBe(21);
    expect(keyToTraktorValue('Bm')).toBe(23);
    for (let v = 0; v < 24; v++) expect(keyToTraktorValue(traktorValueToKey(v))).toBe(v);
    expect(traktorValueToKey(24)).toBeUndefined();
  });

  it('converts to Camelot', () => {
    expect(keyToCamelot('Am')).toBe('8A');
    expect(keyToCamelot('C')).toBe('8B');
    expect(keyToCamelot('G')).toBe('9B');
    expect(keyToCamelot('F')).toBe('7B');
    expect(keyToCamelot('Em')).toBe('9A');
    expect(keyToCamelot('12A')).toBe('12A');
  });
});

describe('model helpers', () => {
  it('converts seconds and frames', () => {
    expect(secToFrames(1.5, 44100)).toBe(66150);
    expect(framesToSec(66150, 44100)).toBe(1.5);
    expect(framesToSec(10, 0)).toBe(0);
  });

  it('maps stars', () => {
    expect([0, 1, 2, 3, 4, 5].map(starsToByte)).toEqual([0, 51, 102, 153, 204, 255]);
    expect([0, 51, 102, 153, 204, 255, 60].map(byteToStars)).toEqual([0, 1, 2, 3, 4, 5, 1]);
  });

  it('formats numbers and colors', () => {
    expect(fmtNum(128, 3)).toBe('128');
    expect(fmtNum(1.2345678, 3)).toBe('1.235');
    expect(parseHexColor('#FF0080')).toBe(0xff0080);
    expect(parseHexColor('0x00ff00')).toBe(0x00ff00);
    expect(parseHexColor('zz')).toBeUndefined();
  });

  it('maps cue kinds to app CueType', () => {
    expect(CUE_KIND_TO_CUE_TYPE.hotcue).toBe(1);
    expect(CUE_KIND_TO_CUE_TYPE.main).toBe(2);
    expect(CUE_KIND_TO_CUE_TYPE.memory).toBeNull();
    expect(cueTypeToCueKind(7)).toBe('outro');
    expect(cueTypeToCueKind(3)).toBeNull();
  });
});
