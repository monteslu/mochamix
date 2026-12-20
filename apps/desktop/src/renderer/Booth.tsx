import { Setup } from './Setup.js';
import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useDj } from './dj-context.js';
import { Collection, type Run } from './Collection.js';
import { Prepare, useTimeline } from './Prepare.js';
import { silence } from './booth-audio.js';
import { Performance } from './Performance.js';
import { Show } from './Show.js';
import { saved, save } from './preparation.js';
import './booth.css';
export function Booth() {
  const rt = useDj(),
    [open, toggle] = useState(false),
    [page, tab] = useState(0),
    [message, status] = useState(''),
    [lang, change] = useState(() => saved('lang', 0));
  const [live, setLive] = useState(false);
  useTimeline(rt);
  const run: Run = (f) => {
    status('');
    try {
      void Promise.resolve(f()).then(
        (v) => {
          if (typeof v === 'string') status(v);
        },
        (e) => status(String(e)),
      );
    } catch (e) {
      status(String(e));
    }
  };
  function close() {
    silence();
    toggle(false);
  }
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open]);
  return (
    <>
      <button
        className="tiny"
        style={live ? { color: '#ff7777' } : undefined}
        onClick={() => {
          if (live) tab(3);
          toggle(true);
        }}
      >
        {live ? '● Studio live' : 'Studio'}
      </button>
      {createPortal(
        <section
          hidden={!open}
          role="dialog"
          aria-label="DJ booth"
          className="booth"
          onKeyDown={(e) => {
            if (e.key === 'Escape') close();
            e.stopPropagation();
          }}
        >
          <nav>
            {(lang
              ? ['Colección', 'Preparar', 'Actuar', 'Escenario', 'Fácil']
              : ['Collection', 'Prepare', 'Perform', 'Show', 'Easy']
            ).map((p, i) => (
              <button
                key={p}
                className={page === i ? 'on' : ''}
                onClick={() => {
                  tab(i);
                  status('');
                }}
              >
                {p}
              </button>
            ))}
            <output style={{ flex: 1 }}>{message}</output>
            <button
              onClick={() => {
                change(1 - lang);
                save('lang', 1 - lang);
              }}
            >
              {lang ? 'EN' : 'ES'}
            </button>
            <button onClick={close}>{lang ? 'Cerrar' : 'Close'}</button>
          </nav>
          {open && page === 0 && <Collection run={run} />}
          {open && page === 1 && <Prepare run={run} />}
          <div hidden={page !== 2}>
            <Performance run={run} />
          </div>
          <div hidden={page !== 3}>
            <Show run={run} active={setLive} />
          </div>
          <div hidden={page !== 4}>
            <Setup run={run} />
          </div>
        </section>,
        document.body,
      )}
    </>
  );
}
