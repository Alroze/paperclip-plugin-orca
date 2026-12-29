// The "Orca" tab on the task page: Orca work for this task. Read only.
import { useEffect, useRef } from 'react';
import { usePluginData, useHostNavigation, type PluginDetailTabProps } from '@paperclipai/plugin-sdk/ui';
import type { IssueOrcaView, OrcaWorkerView, ReviewLinkView } from '../issue-view.ts';
import { css } from './style.ts';

const REFRESH_MS = 20_000;
const duration = (ms: number): string => {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
const when = (ms: number) => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Plain-language outcomes for a closed worker. */
const OUTCOME: Record<string, string> = {
  auto_collected: 'Finished, result collected', closed_by_agent: 'Closed by the agent', no_result: 'Finished without a result',
  provider_error: 'Provider error, no result', auto_timeout: 'Closed after the time limit', superseded: 'Replaced by a newer worker',
  gone: 'Session gone', launch_failed: 'Launch failed',
};
const outcome = (w: OrcaWorkerView) => (w.closeReason ? OUTCOME[w.closeReason] ?? w.closeReason.replace(/_/g, ' ') : w.closedAt === null ? 'Finished, waiting to be collected' : 'Closed');
const bad = (w: OrcaWorkerView) => w.closeReason === 'no_result' || w.closeReason === 'provider_error' || w.closeReason === 'launch_failed';
const modelText = (w: { model: string | null; agent: string | null }) => w.model ?? w.agent ?? 'unknown model';

function ModelCell({ w }: { w: { model: string | null; provider: string | null; agent: string | null } }) {
  return <><code>{modelText(w)}</code>{w.provider && <span className="hint"> ({w.provider})</span>}</>;
}

function ReviewRow({ r, nav }: { r: ReviewLinkView; nav: ReturnType<typeof useHostNavigation> }) {
  const task = r.identifier ? <a {...nav.linkProps(`/issues/${encodeURIComponent(r.identifier)}`)}>{r.identifier}</a> : <span className="muted">another task</span>;
  return (
    <li>
      {r.direction === 'reviewed-by' ? <>{r.roleLabel} by {task}</> : <>{r.roleLabel} of {task}</>}
      <span> with <ModelCell w={r} /></span>
      <span className="hint">{r.open ? ' running' : r.closeReason ? `, ${OUTCOME[r.closeReason] ?? r.closeReason.replace(/_/g, ' ')}` : ''}, {when(r.launchedAt)}</span>
    </li>
  );
}

export function OrcaIssueTab({ context }: PluginDetailTabProps) {
  const companyId = context.companyId ?? '';
  const issueId = context.entityId;
  const nav = useHostNavigation();
  const q = usePluginData<IssueOrcaView>('issue-orca', { companyId, issueId });
  const refresh = useRef(q.refresh);
  refresh.current = q.refresh;
  useEffect(() => {
    if (!companyId || !issueId) return;
    const t = setInterval(() => { if (typeof document === 'undefined' || !document.hidden) refresh.current(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [companyId, issueId]);

  const d = q.data;
  const body = () => {
    if (!companyId || !issueId) return <p className="muted">Open a task to see its Orca work.</p>;
    if (!d) return q.error ? null : <p className="muted" role="status">Loading…</p>;
    if (!d.visible) return <p className="muted">The Orca bridge cannot read this task, so it shows nothing for it.</p>;
    const none = !d.active.length && !d.history.length && !d.reviews.length;
    if (none) return <p className="muted">No Orca work for this task yet.</p>;
    return (
      <>
        <p role="status" aria-live="polite">
          <strong>{count(d.activeCount, 'active worker')}</strong>, {d.finishedCount + d.waitingCount} finished{d.historyTruncated ? ` (latest ${d.finishedCount} shown)` : ''}.
          {' '}{d.lanes.length ? `Lanes in use: ${d.lanes.join(', ')}.` : 'No lane in use.'}
        </p>
        {!d.cli.ok && <div className="banner info" role="status">The Orca CLI could not be read, so which workers are running is a best guess.</div>}
        <section className="card" aria-labelledby="orca-tab-active">
          <h3 id="orca-tab-active">Active workers</h3>
          {d.active.length === 0 ? <p className="muted">No worker is running for this task.</p> : (
            <div className="scroll" tabIndex={0}><table>
              <thead><tr><th scope="col">Purpose</th><th scope="col">Model</th><th scope="col" className="num">Lane</th><th scope="col">Started</th><th scope="col">Status</th><th scope="col">Worktree</th><th scope="col">Terminal</th></tr></thead>
              <tbody>{d.active.map((w) => (
                <tr key={w.id}>
                  <th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>{w.roleLabel}</th>
                  <td><ModelCell w={w} /></td>
                  <td className="num">{w.lane ?? '–'}</td>
                  <td>{when(w.launchedAt)} <span className="hint">({duration(w.durationMs)})</span></td>
                  <td>{w.status ?? w.state ?? 'unknown'}</td>
                  <td style={{ wordBreak: 'break-all' }}>{w.worktree ? <code>{w.worktree}</code> : '–'}</td>
                  <td style={{ wordBreak: 'break-all' }}>{w.terminal ?? w.session ?? '–'}</td>
                </tr>))}</tbody>
            </table></div>
          )}
        </section>
        <section className="card" aria-labelledby="orca-tab-history">
          <h3 id="orca-tab-history">History</h3>
          {d.history.length === 0 ? <p className="muted">No finished workers yet.</p> : (
            <div className="scroll" tabIndex={0}><table>
              <thead><tr><th scope="col">Purpose</th><th scope="col">Model</th><th scope="col">Started</th><th scope="col" className="num">Took</th><th scope="col">Outcome</th></tr></thead>
              <tbody>{d.history.map((w) => (
                <tr key={w.id}>
                  <th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>{w.roleLabel}</th>
                  <td><ModelCell w={w} /></td>
                  <td>{when(w.launchedAt)}</td>
                  <td className="num">{duration(w.durationMs)}</td>
                  <td><span className={bad(w) ? 'full' : undefined}>{outcome(w)}</span></td>
                </tr>))}</tbody>
            </table></div>
          )}
        </section>
        <section className="card" aria-labelledby="orca-tab-reviews">
          <h3 id="orca-tab-reviews">Reviews</h3>
          {d.reviews.length === 0 ? <p className="muted">No review links for this task.</p> : (
            <ul className="lanes">{d.reviews.map((r) => <ReviewRow key={`${r.direction}-${r.issueId}-${r.launchedAt}-${r.model}`} r={r} nav={nav} />)}</ul>
          )}
        </section>
      </>
    );
  };

  return (
    <section className="orca" aria-label="Orca work for this task" style={{ padding: 4 }}>
      <style>{css}</style>
      <div className="row spread">
        <p className="hint" role="status">{d ? `Updated ${clock(d.generatedAt)}. Refreshes every 20 seconds.` : ''}</p>
        <button type="button" className="btn small" onClick={() => q.refresh()} disabled={q.loading} aria-label="Refresh Orca work now">{q.loading ? 'Refreshing…' : 'Refresh'}</button>
      </div>
      {q.error && <div className="banner error" role="alert">Could not load the Orca work for this task: {q.error.message}{d ? ' Showing the last answer.' : ''}</div>}
      {body()}
    </section>
  );
}
