// Main-menu entry and the lanes page: active Orca workers per role and per model lane for the current company.
import { useEffect, useRef } from 'react';
import { usePluginData, useHostLocation, useHostNavigation, type PluginPageProps, type PluginSidebarProps } from '@paperclipai/plugin-sdk/ui';
import type { LaneStatus, LanesStatus, RoleKey } from '../lanes.ts';
import { css } from './style.ts';

/** The page's route under the company prefix (manifest slot `orca-lanes-page`). */
export const LANES_ROUTE = '/orca-bridge';
const REFRESH_MS = 30_000;

const duration = (ms: number): string => {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const SHORT: Record<RoleKey, string> = { implement: 'development', review: 'review', qa: 'QA', security: 'security', plan: 'plan', none: 'watched' };

function Icon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 6h16" /><path d="M4 12h16" /><path d="M4 18h16" /><circle cx="9" cy="6" r="1.5" fill="currentColor" /><circle cx="15" cy="12" r="1.5" fill="currentColor" /><circle cx="7" cy="18" r="1.5" fill="currentColor" />
    </svg>
  );
}

/** Left menu entry. Uses the host's sidebar row classes so it lines up with the built-in items. */
export function OrcaSidebarLink({ context }: PluginSidebarProps) {
  const nav = useHostNavigation();
  const loc = useHostLocation();
  if (!context.companyId) return null;
  const active = loc.pathname === nav.resolveHref(LANES_ROUTE) || loc.pathname.startsWith(`${nav.resolveHref(LANES_ROUTE)}/`);
  return (
    <a {...nav.linkProps(LANES_ROUTE)} aria-current={active ? 'page' : undefined}
      className={`flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 text-left font-medium transition-colors ${active ? 'bg-sidebar-accent text-sidebar-accent-foreground' : 'text-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'}`}
      style={{ textDecoration: 'none' }}>
      <span className="relative flex size-4 shrink-0 items-center justify-center"><Icon /></span>
      <span className="min-w-0 flex-1 truncate">Orca bridge</span>
    </a>
  );
}

function roleList(l: LaneStatus): string {
  const parts = Object.entries(l.activeRoles).map(([r, n]) => `${n} ${SHORT[r as RoleKey]}`);
  return parts.length ? parts.join(', ') : '–';
}

function LaneRow({ l }: { l: LaneStatus }) {
  const full = l.maxConcurrent !== null && l.active !== null && l.active >= l.maxConcurrent;
  const use = l.active === null ? '?' : String(l.active);
  return (
    <tr>
      <th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)', whiteSpace: 'normal' }}>
        <code>{l.model}</code> <span className="hint">({l.agent}){l.inSettings ? '' : ', no longer in the settings'}</span>
      </th>
      <td>{l.providerName}</td>
      <td className="num">
        <span className={full ? 'full' : undefined}>{l.maxConcurrent === null ? `${use} (no cap)` : `${use} / ${l.maxConcurrent}`}</span>
        {full && <span className="sr"> lane full</span>}
      </td>
      <td>{roleList(l)}</td>
      <td className="num">{l.open}</td>
    </tr>
  );
}

export function OrcaLanesPage({ context }: PluginPageProps) {
  const companyId = context.companyId ?? '';
  const nav = useHostNavigation();
  const q = usePluginData<LanesStatus>('lanes-status', { companyId });
  const refresh = useRef(q.refresh);
  refresh.current = q.refresh;
  useEffect(() => {
    if (!companyId) return;
    const t = setInterval(() => { if (typeof document === 'undefined' || !document.hidden) refresh.current(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [companyId]);

  if (!companyId) return <section className="orca"><style>{css}</style><p>Open a company to see its Orca lanes.</p></section>;
  const d = q.data;
  const totalActive = d?.cli.ok ? d.workers.length : null;

  return (
    <section className="orca" aria-labelledby="orca-lanes-title" style={{ padding: 16 }}>
      <style>{css}</style>
      <div className="row spread">
        <h2 id="orca-lanes-title">Orca bridge</h2>
        <div className="row">
          <button type="button" className="btn" onClick={() => q.refresh()} disabled={q.loading} aria-label="Refresh lane use now">{q.loading ? 'Refreshing…' : 'Refresh'}</button>
          <a className="btn" style={{ textDecoration: 'none' }} {...nav.linkProps('/company/settings/orca')}>Lane settings</a>
        </div>
      </div>
      <p className="muted">Orca workers running now for this company, by role and by model lane. A worker is active while its Orca session is working, or for its first 10 minutes before it reports, the same rule the lane caps use at launch.</p>
      <p className="hint" role="status" aria-live="polite">
        {d ? `Updated ${clock(d.generatedAt)}. Refreshes every 30 seconds.` : q.loading ? 'Loading…' : ''}
      </p>
      {q.error && <div className="banner error" role="alert">Could not load lane use: {q.error.message}{d ? ' Showing the last answer.' : ''}</div>}
      {d && !d.cli.ok && (
        <div className="banner error" role="alert">
          <strong>The Orca CLI could not be read, so active counts are unknown.</strong>
          <p>{d.cli.error}</p>
          <p>Below are the open workers the plugin has on record, with their state unknown.</p>
        </div>
      )}
      {d && (
        <>
          <section className="card" aria-labelledby="orca-by-role">
            <h3 id="orca-by-role">Active by role{totalActive !== null ? ` (${totalActive} in all)` : ''}</h3>
            <ul className="stats">
              {d.roles.map((r) => (
                <li className="stat" key={r.role} aria-label={`${r.label}: ${r.active === null ? 'unknown' : r.active} active, ${r.open} open`}>
                  <span className="n" aria-hidden="true">{r.active === null ? '?' : r.active}</span>
                  <span className="l" aria-hidden="true">{r.label}</span>
                  <span className="hint" aria-hidden="true">{r.open} open</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="card" aria-labelledby="orca-by-lane">
            <h3 id="orca-by-lane">Model lanes</h3>
            <p className="hint">Active against the cap, company-wide. Only workers the plugin launched count against a lane. Open counts every worker not yet closed, finished ones included.</p>
            <div className="scroll">
              <table>
                <caption className="sr">Active workers per model lane</caption>
                <thead><tr><th scope="col">Model</th><th scope="col">Provider</th><th scope="col" className="num">Active / cap</th><th scope="col">Doing</th><th scope="col" className="num">Open</th></tr></thead>
                <tbody>{d.lanes.map((l) => <LaneRow key={l.key} l={l} />)}</tbody>
              </table>
            </div>
          </section>

          <section className="card" aria-labelledby="orca-workers">
            <h3 id="orca-workers">{d.cli.ok ? 'Active workers' : 'Open workers (state unknown)'}</h3>
            {d.workers.length === 0
              ? <p className="muted">{d.cli.ok ? 'No workers are active.' : 'No open workers on record.'}</p>
              : (
                <div className="scroll">
                  <table>
                    <caption className="sr">{d.cli.ok ? 'Active workers, longest running first' : 'Open workers, oldest first'}</caption>
                    <thead><tr><th scope="col">Task</th><th scope="col">Model</th><th scope="col">Role</th><th scope="col">State</th><th scope="col" className="num">Running for</th></tr></thead>
                    <tbody>
                      {d.workers.map((w) => (
                        <tr key={w.id}>
                          <th scope="row" style={{ fontWeight: 500 }}><a {...nav.linkProps(`/issues/${encodeURIComponent(w.task)}`)}>{w.task}</a></th>
                          <td>{w.model ? <code>{w.model}</code> : <span className="muted">{w.source === 'watched' ? 'watched session' : 'unknown'}</span>}</td>
                          <td>{w.roleLabel}</td>
                          <td>{w.state}</td>
                          <td className="num">{duration(w.runningMs)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
          </section>
        </>
      )}
    </section>
  );
}
