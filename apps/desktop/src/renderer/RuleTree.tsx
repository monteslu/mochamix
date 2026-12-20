import React from 'react';
import type { Rule } from './preparation.js';
export function RuleTree({ rules, choose }: { rules: Rule[]; choose: (rule: Rule) => void }) {
  const folders = new Map<string, Rule[]>();
  for (const rule of rules) {
    const path = rule.name
      .split('/')
      .slice(0, -1)
      .map((x) => x.trim())
      .join(' / ');
    if (!folders.has(path)) folders.set(path, []);
    folders.get(path)!.push(rule);
  }
  const button = (r: Rule) => (
    <button key={r.name} style={{ color: r.color }} title={r.name} onClick={() => choose(r)}>
      {r.favorite ? '★ ' : ''}
      {r.name.split('/').at(-1)?.trim()}
    </button>
  );
  return (
    <div className="box-row">
      {rules.filter((r) => r.favorite && r.name.includes('/')).map(button)}
      {[...folders]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([path, entries]) =>
          path ? (
            <details key={path}>
              <summary>
                {path} ({entries.length})
              </summary>
              {entries.map(button)}
            </details>
          ) : (
            <React.Fragment key="root">{entries.map(button)}</React.Fragment>
          ),
        )}
    </div>
  );
}
