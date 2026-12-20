/** Session storage and GPU availability in the web build's status bar. */
import { useState } from 'react';

const IS_WEB = (window as unknown as { __DJ_WEB__?: boolean }).__DJ_WEB__ === true;
const HAS_WEBGPU = 'gpu' in navigator;

export function WebBanner(): React.JSX.Element | null {
  const [dismissed, setDismissed] = useState(false);
  if (!IS_WEB || dismissed) return null;

  return (
    <div className="web-banner">
      {!HAS_WEBGPU && (
        <span className="web-banner-warn">
          Stem separation needs WebGPU.{' '}
          <a href="https://mochamix.org/webgpu" target="_blank" rel="noopener">
            Setup
          </a>
          .
        </span>
      )}
      <span className="web-banner-msg">
        Web session · Library and playlists clear on reload.
      </span>
      <a className="web-banner-cta" href="https://mochamix.org/download.html" target="_blank" rel="noopener">
        Desktop app ↗
      </a>
      <button className="web-banner-x" onClick={() => setDismissed(true)} aria-label="Dismiss">
        ✕
      </button>
    </div>
  );
}
