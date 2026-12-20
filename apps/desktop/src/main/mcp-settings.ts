import { startMcpServer, type McpDeps } from './mcp-server.js';
import type { McpSettings } from '../shared/ipc.js';

export function manageMcp(deps: McpDeps) {
  const override = process.env.MOCHAMIX_MCP_PORT || undefined;
  const db = deps.db();
  let port = Number(override ?? db.getSetting('mcpPort') ?? 47820);
  let active: Awaited<ReturnType<typeof startMcpServer>> | undefined;
  let error = '';
  async function apply(enabled: boolean, next: number, persist: boolean) {
    error = '';
    if (enabled && (!Number.isInteger(next) || next < 1 || next > 65535)) {
      error = 'Choose a port from 1 to 65535.';
      return;
    }
    if (active && (!enabled || port !== next)) {
      active.server.close();
      active.server.closeAllConnections();
      active = undefined;
    }
    if (Number.isInteger(next) && next >= 1 && next <= 65535) port = next;
    if (enabled && !active) {
      try {
        active = await startMcpServer(deps, port);
        console.log('[mcp] MochaMix MCP at', active.url);
      } catch (e) {
        error =
          (e as NodeJS.ErrnoException).code === 'EADDRINUSE'
            ? 'Port ' + port + ' is already in use. Choose another port.'
            : String(e);
        console.warn('[mcp]', error);
      }
    }
    if (persist) {
      db.setSetting('mcpPort', String(port));
      db.setSetting('mcpEnabled', active ? '1' : '0');
    }
  }
  let pending = apply(override !== undefined || db.getSetting('mcpEnabled') === '1', port, false);
  return async (change?: { enabled: boolean; port: number }): Promise<McpSettings> => {
    if (change) pending = pending.then(() => apply(change.enabled === true, change.port, true));
    await pending;
    return {
      enabled: !!active,
      url: active?.url ?? '',
      port,
      error,
      override: override !== undefined,
    };
  };
}
