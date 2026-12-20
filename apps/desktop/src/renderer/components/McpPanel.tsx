import { useEffect, useState } from 'react';
import type { McpSettings } from '../../shared/ipc.js';

export function McpPanel(): React.JSX.Element {
  const [status, setStatus] = useState<McpSettings>();
  const [port, setPort] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function update(enabled?: boolean) {
    setBusy(true);
    setMessage('');
    try {
      const result = await window.dj.mcpSettings!(
        enabled === undefined ? undefined : { enabled, port: Number(port) },
      );
      setStatus(result);
      if (enabled !== undefined) window.dispatchEvent(new Event('mcp-change'));
      setPort(String(result.port));
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void update();
  }, []);
  const valid = Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535;
  const enabled = !!status?.enabled;
  return (
    <div className="prefs-panel agent-settings">
      <h3>Agent control (MCP)</h3>
      <p>
        Allow local agents to search your library, control live audio, edit cues and playlists, and
        record your mix. Enable only with trusted software on this computer.
      </p>
      <label className="prefs-row">
        <input
          type="checkbox"
          checked={enabled}
          disabled={!status || busy || (!enabled && !valid)}
          onChange={(e) => void update(e.target.checked)}
        />{' '}
        Enable MCP server
      </label>
      <div className="prefs-row">
        <label>
          Port{' '}
          <input
            type="number"
            min="1"
            max="65535"
            value={port}
            disabled={busy}
            onChange={(e) => setPort(e.target.value)}
          />
        </label>
        <button
          className="tiny"
          disabled={busy || !valid || Number(port) === status?.port}
          onClick={() => void update(enabled)}
        >
          Apply port
        </button>
      </div>
      {!valid && status && <p>Choose a port from 1 to 65535.</p>}
      <p role="status">
        {busy
          ? 'Checking…'
          : status?.error || (enabled ? 'Listening on this computer' : 'Server off')}
      </p>
      {enabled && (
        <div className="prefs-row">
          <input
            aria-label="MCP URL"
            readOnly
            value={status?.url}
            onFocus={(e) => e.target.select()}
          />
          <button
            className="tiny"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(status!.url);
                setMessage('URL copied');
              } catch {
                setMessage('Select the URL and copy it manually.');
              }
            }}
          >
            Copy URL
          </button>
        </div>
      )}
      <p aria-live="polite">{message}</p>
      <h3>Connect an agent</h3>
      <ol>
        <li>Enable the server and copy its URL.</li>
        <li>
          In your agent’s MCP settings, add a server named MochaMix. Choose Streamable HTTP and
          paste the URL. Keep MochaMix open.
        </li>
        <li>
          Ask the agent to call <code>status</code> and report what’s playing before changing
          anything.
        </li>
      </ol>
      <p className="prefs-note">
        No login is required. Other local programs can also send commands. Disabling blocks new
        requests. Audio and actions already underway may continue.
        {status?.override && ' MOCHAMIX_MCP_PORT overrides saved settings at startup.'}
      </p>
    </div>
  );
}
