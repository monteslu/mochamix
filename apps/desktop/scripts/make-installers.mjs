/**
 * Build desktop installers with electron-builder from the self-contained publish/ package
 * (the same build `npx mochamix-app` runs, so both distributions ship identical code).
 *
 *   npm run dist            installers for this OS
 *   npm run dist -- --linux AppImage + .deb     --mac  .dmg     --win  NSIS .exe
 *
 * Output: apps/desktop/dist-installers/. Nothing is uploaded (publish: null).
 *
 * Signing is opt-in through electron-builder's standard environment variables, so no
 * secrets live in the repo:
 *   macOS:   CSC_LINK + CSC_KEY_PASSWORD (Developer ID cert), and for notarization
 *            APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID
 *   Windows: CSC_LINK + CSC_KEY_PASSWORD (code-signing cert)
 * Without them the build is unsigned (fine for Linux and for local testing).
 *
 * Icon: build/icon.png (1024x1024, rendered from build/icon.svg); electron-builder derives
 * .icns / .ico / the Linux icon theme sizes from it.
 */

import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, '..');
const publish = join(desktop, 'publish');
const stage = join(desktop, 'installer-app');
const require = createRequire(import.meta.url);

if (!existsSync(join(publish, 'package.json'))) {
  console.error('make-installers: run `npm run pack:publish` first (publish/ is missing)');
  process.exit(1);
}

// Stage publish/ as the app: electron-builder supplies Electron itself, so it must not be
// a dependency, and the npx-only postinstall/bin are irrelevant inside an installer.
rmSync(stage, { recursive: true, force: true });
cpSync(publish, stage, { recursive: true });
const pkg = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'));
delete pkg.dependencies.electron;
delete pkg.scripts;
delete pkg.bin;
pkg.productName = 'MochaMix';
// window <-> launcher association on Linux desktops (WM_CLASS / app_id)
pkg.desktopName = 'mochamix.desktop';
writeFileSync(join(stage, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
execFileSync('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: stage, stdio: 'inherit' });

const electronVersion = require('electron/package.json').version;
const hasIcon = existsSync(join(desktop, 'build', 'icon.png'));
const argv = process.argv.slice(2);
const targets = { linux: argv.includes('--linux'), mac: argv.includes('--mac'), win: argv.includes('--win') };

const { build } = require('electron-builder');
await build({
  projectDir: stage,
  ...(targets.linux ? { linux: [] } : {}),
  ...(targets.mac ? { mac: [] } : {}),
  ...(targets.win ? { win: [] } : {}),
  config: {
    appId: 'org.mochamix.app',
    productName: 'MochaMix',
    copyright: 'Copyright Luis Montes. GPL-3.0-or-later.',
    electronVersion,
    directories: { output: process.env.MOCHAMIX_INSTALLER_DIR || join(desktop, 'dist-installers'), buildResources: join(desktop, 'build') },
    files: ['**/*'],
    asar: true,
    publish: null,
    ...(hasIcon ? { icon: join(desktop, 'build', 'icon.png') } : {}),
    linux: {
      target: ['AppImage', 'deb'],
      category: 'Audio',
      synopsis: 'Open-source, stem-native DJ software',
      maintainer: 'Luis Montes',
      syncDesktopName: true,
    },
    deb: { depends: [] },
    mac: {
      target: ['dmg'],
      category: 'public.app-category.music',
      hardenedRuntime: true,
      entitlements: join(desktop, 'build', 'entitlements.mac.plist'),
      entitlementsInherit: join(desktop, 'build', 'entitlements.mac.plist'),
      extendInfo: { NSMicrophoneUsageDescription: 'MochaMix uses audio inputs for microphones, line inputs and timecode vinyl (DVS).' },
      notarize: !!(process.env.APPLE_ID && process.env.APPLE_TEAM_ID),
    },
    win: { target: ['nsis'] },
    nsis: { oneClick: false, allowToChangeInstallationDirectory: true },
  },
});
console.log('installers →', process.env.MOCHAMIX_INSTALLER_DIR || join(desktop, 'dist-installers'));
