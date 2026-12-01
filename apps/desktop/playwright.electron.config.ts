import { defineConfig } from '@playwright/test';

// E2E against the REAL Electron app (main process + IPC + SQLite library), not the
// browser build. Each run uses an isolated profile under test-results/ (XDG_CONFIG_HOME),
// so it never touches the user's real library. Build first: npm run build.
export default defineConfig({
  testDir: './e2e-electron',
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  timeout: 90_000,
});
