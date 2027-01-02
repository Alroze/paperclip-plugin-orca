// Pieces shared by the Orca tab (classic layout) and the Orca panel (task header, chat layout). Read only.
import { useEffect, useRef } from 'react';
import { useHostNavigation } from '@paperclipai/plugin-sdk/ui';
import type { IssueOrcaView, OrcaWorkerView, ReviewLinkView, SubagentView } from '../issue-view.ts';

export const REFRESH_MS = 20_000;
export const duration = (ms: number): string => {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
export const when = (ms: number) => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const usd = (cents: string) => {
  const v = Number(cents) / 100;
  return v === 0 ? '$0' : v < 0.01 ? '<$0.01' : `$${v.toFixed(2)}`;
};
export const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
export const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Plain-language outcomes for a closed worker. */
const OUTCOME: Record<string, string> = {
  auto_collected: 'Finished, result collected', closed_by_agent: 'Closed by the agent', no_result: 'Finished without a result',
  provider_error: 'Provider error, no result', auto_timeout: 'Closed after the time limit', superseded: 'Replaced by a newer worker',
  gone: 'Session gone', launch_failed: 'Launch failed',
};
const outcome = (w: OrcaWorkerView) => (w.closeReason ? OUTCOME[w.closeReason] ?? w.closeReason.replace(/_/g, ' ') : w.closedAt === null ? 'Finished, waiting to be collected' : 'Closed');
const bad = (w: OrcaWorkerView) => w.closeReason === 'no_result' || w.closeReason === 'provider_error' || w.closeReason === 'launch_failed';
const modelText = (w: { model: string | null; agent: string | null }) => w.model ?? w.agent ?? 'unknown model';

export function UsageCell({ w }: { w: OrcaWorkerView }) {
  const u = w.usage;
  if (!u || u.status === 'none') return <span className="muted">–</span>;
  if (u.status === 'unknown') return <span className="muted">usage unknown</span>;
  return <>
    {usd(u.billedCents !== '0.0000000' || u.notionalCents === '0.0000000' ? u.billedCents : u.notionalCents)}
    <span className="hint"> {u.notionalCents !== '0.0000000' ? 'API equivalent, ' : ''}{tokens(u.input + u.cached)} in, {tokens(u.output)} out{u.estimated ? ', estimated split' : ''}</span>
  </>;
}

const SUB_STATE: Record<SubagentView['state'], string> = { finished: 'finished', working: 'working', stopped: 'stopped without finishing' };

/** 0.22.1: the Claude sub-agents a worker ran: task, model, state, tokens and a short final message. */
export function SubagentList({ subs, label }: { subs: SubagentView[]; label: string }) {
  return (
    <ul className="subs" aria-label={label}>
      {subs.map((x) => (
        <li key={x.id}>
          <span aria-hidden="true">↳ </span><strong>{x.description ?? 'sub-agent'}</strong>
          {x.model && <> · <code>{x.model}</code></>}
          {' · '}<span className={x.state === 'stopped' ? 'full' : undefined}>{SUB_STATE[x.state]}</span>
          {x.lastAt !== null && <span className="hint"> {x.state === 'working' ? 'last activity' : ''} {clock(x.lastAt)}{x.startedAt !== null ? `, took ${duration(x.lastAt - x.startedAt)}` : ''}</span>}
          <span className="hint"> · {tokens(x.input + x.cached)} in, {tokens(x.output)} out</span>
          {x.final && <div className="hint" style={{ marginLeft: 16 }}>{x.final}</div>}
        </li>
      ))}
    </ul>
  );
}

export function ModelCell({ w }: { w: { model: string | null; provider: string | null; agent: string | null } }) {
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


/** Refresh every 20 s; with onlyVisible, only while the browser tab is visible. */
export function useIssueRefresh(refreshFn: () => void, enabled: boolean): void {
  const refresh = useRef(refreshFn);
  refresh.current = refreshFn;
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => { if (typeof document === 'undefined' || document.visibilityState !== 'hidden') refresh.current(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [enabled]);
}

/** Active workers, history and reviews of one task. `history` may be a shortened list. */
export function OrcaSections({ d, history, idp }: { d: IssueOrcaView; history: OrcaWorkerView[]; idp: string }) {
  const nav = useHostNavigation();
  return (
    <>
    <section className="card" aria-labelledby={`${idp}-active`}>
      <h3 id={`${idp}-active`}>Active workers</h3>
      {d.active.length === 0 ? <p className="muted">No worker is running for this task.</p> : (
        <div className="scroll" tabIndex={0}><table>
          <thead><tr><th scope="col">Purpose</th><th scope="col">Model</th><th scope="col" className="num">Lane</th><th scope="col">Started</th><th scope="col">Status</th><th scope="col">Worktree</th><th scope="col">Terminal</th><th scope="col">Usage</th></tr></thead>
          <tbody>{d.active.flatMap((w) => [
            <tr key={w.id}>
              <th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>{w.roleLabel}</th>
              <td><ModelCell w={w} /></td>
              <td className="num">{w.lane ?? '–'}</td>
              <td>{when(w.launchedAt)} <span className="hint">({duration(w.durationMs)})</span></td>
              <td>{w.status ?? w.state ?? 'unknown'}</td>
              <td style={{ wordBreak: 'break-all' }}>{w.worktree ? <code>{w.worktree}</code> : '–'}</td>
              <td style={{ wordBreak: 'break-all' }}>{w.terminal ?? w.session ?? '–'}</td>
              <td><UsageCell w={w} /></td>
            </tr>,
            w.subagents?.length ? <tr key={`${w.id}-subs`}><td colSpan={8}><SubagentList subs={w.subagents} label={`Sub-agents of the ${w.roleLabel.toLowerCase()} worker`} /></td></tr> : null,
            ])}</tbody>
        </table></div>
      )}
    </section>
    <section className="card" aria-labelledby={`${idp}-history`}>
      <h3 id={`${idp}-history`}>History</h3>
      {history.length === 0 ? <p className="muted">No finished workers yet.</p> : (
        <div className="scroll" tabIndex={0}><table>
          <thead><tr><th scope="col">Purpose</th><th scope="col">Model</th><th scope="col">Started</th><th scope="col" className="num">Took</th><th scope="col">Outcome</th><th scope="col">Usage</th></tr></thead>
          <tbody>{history.flatMap((w) => [
            <tr key={w.id}>
              <th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>{w.roleLabel}</th>
              <td><ModelCell w={w} /></td>
              <td>{when(w.launchedAt)}</td>
              <td className="num">{duration(w.durationMs)}</td>
              <td><span className={bad(w) ? 'full' : undefined}>{outcome(w)}</span></td>
              <td><UsageCell w={w} /></td>
            </tr>,
            w.subagents?.length ? <tr key={`${w.id}-subs`}><td colSpan={6}><SubagentList subs={w.subagents} label={`Sub-agents of the ${w.roleLabel.toLowerCase()} worker`} /></td></tr> : null,
            ])}</tbody>
        </table></div>
      )}
    </section>
    <section className="card" aria-labelledby={`${idp}-reviews`}>
      <h3 id={`${idp}-reviews`}>Reviews</h3>
      {d.reviews.length === 0 ? <p className="muted">No review links for this task.</p> : (
        <ul className="lanes">{d.reviews.map((r) => <ReviewRow key={`${r.direction}-${r.issueId}-${r.launchedAt}-${r.model}`} r={r} nav={nav} />)}</ul>
      )}
    </section>
    </>
  );
}
