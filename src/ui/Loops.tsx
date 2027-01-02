// The Orca bridge page's "Check loops" section (0.19.1): plan, plan review and build rounds of every recent loop.
import { Fragment, useEffect, useRef, useState } from 'react';
import { usePluginData, type useHostNavigation } from '@paperclipai/plugin-sdk/ui';
import type { LoopStatus, LoopStepView, LoopView, LoopsView } from '../loops.ts';
import { SubagentList } from './OrcaShared.tsx';

const REFRESH_MS = 30_000;
const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const dayHm = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
const mins = (ms: number) => { const m = Math.max(0, Math.round(ms / 60_000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`; };

const STATUS: Record<LoopStatus, { label: string; colour: string }> = {
  planning: { label: 'Planning', colour: '#2563eb' },
  plan_review: { label: 'Plan review', colour: '#7c3aed' },
  building: { label: 'Building', colour: '#2563eb' },
  checking: { label: 'Running checks', colour: '#0891b2' },
  in_review: { label: 'Green, to code review', colour: '#16a34a' },
  stopped: { label: 'Stopped', colour: '#dc2626' },
  launch_failed: { label: 'Could not continue', colour: '#dc2626' },
  lost: { label: 'Needs a look', colour: '#d97706' },
  task_closed: { label: 'Task closed', colour: '#6b7280' },
};

function stepLabel(s: LoopStepView): string {
  if (s.phase === 'plan') return `Approach${s.planRound > 1 ? ` (attempt ${s.planRound})` : ''}`;
  if (s.phase === 'detail') return `Plan detail${s.planRound > 1 ? ` (attempt ${s.planRound})` : ''}`;
  if (s.phase === 'planReview') return 'Plan review';
  return `Build round ${s.round}`;
}
function stepResult(s: LoopStepView): string {
  if (s.state === 'pending') return s.closedAt === null ? 'running' : 'closed';
  if (s.state === 'checking') return 'running checks';
  if (s.outcome === 'next') return s.note ? s.note : 'done';
  if (s.outcome === 'green') return s.note ?? 'checks passed';
  return s.note ?? s.outcome ?? 'done';
}

function Badge({ status }: { status: LoopStatus }) {
  const s = STATUS[status];
  return <span style={{ display: 'inline-block', padding: '1px 8px', borderRadius: 999, fontSize: 12, fontWeight: 600, color: '#fff', background: s.colour, whiteSpace: 'nowrap' }}>{s.label}</span>;
}

function Steps({ l }: { l: LoopView }) {
  return (
    <table>
      <caption className="sr">Steps of the loop on {l.issueIdentifier}</caption>
      <thead><tr><th scope="col">Step</th><th scope="col">Model</th><th scope="col">Started</th><th scope="col">Took</th><th scope="col">Result</th></tr></thead>
      <tbody>
        {l.steps.flatMap((s) => [
          <tr key={s.workerId}>
            <td>{stepLabel(s)}</td>
            <td><code>{s.model ?? '?'}</code>{s.provider ? <span className="hint"> ({s.provider})</span> : null}</td>
            <td>{hm(s.launchedAt)}</td>
            <td>{s.closedAt !== null ? mins(s.closedAt - s.launchedAt) : '…'}</td>
            <td>{stepResult(s)}</td>
          </tr>,
          s.subagents?.length ? <tr key={`${s.workerId}-subs`}><td colSpan={5}><SubagentList subs={s.subagents} label={`Sub-agents of ${stepLabel(s)}`} /></td></tr> : null,
        ])}
      </tbody>
    </table>
  );
}

export function LoopsSection({ companyId, nav }: { companyId: string; nav: ReturnType<typeof useHostNavigation> }) {
  const q = usePluginData<LoopsView>('loops', { companyId });
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const refresh = useRef(q.refresh);
  refresh.current = q.refresh;
  useEffect(() => {
    if (!companyId) return;
    const t = setInterval(() => { if (typeof document === 'undefined' || !document.hidden) refresh.current(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [companyId]);
  const d = q.data;
  const rows = d?.loops ?? [];
  return (
    <section className="card" aria-labelledby="orca-loops">
      <h3 id="orca-loops">Check loops{d ? ` (${d.counts.running} running, ${d.counts.green} green, ${d.counts.stopped} stopped)` : ''}</h3>
      <p className="hint">Every implementation goes through plan, independent plan review, then build rounds until its checks pass and the plan is done; only then does the code review start. Loops active in the last 48 hours, running ones first. Select a row to see its steps.</p>
      {q.error && <div className="banner error" role="alert">Could not load the check loops: {q.error.message}</div>}
      {!q.error && rows.length === 0 && <p className="muted">{q.loading ? 'Loading…' : 'No check loops in the last 48 hours.'}</p>}
      {rows.length > 0 && (
        <div className="scroll">
          <table>
            <caption className="sr">Check loops, running first</caption>
            <thead><tr><th scope="col">Task</th><th scope="col">Status</th><th scope="col">Now</th><th scope="col">Plan items</th><th scope="col">Started</th><th scope="col">Steps</th></tr></thead>
            <tbody>
              {rows.map((l) => (
                <Fragment key={l.key}>
                  <tr>
                    <td><a {...nav.linkProps(`/issues/${encodeURIComponent(l.issueIdentifier)}`)}>{l.issueIdentifier}</a></td>
                    <td><Badge status={l.status} /></td>
                    <td>{l.statusText}</td>
                    <td>{l.planItems ? (l.planItems.total ? `${l.planItems.total - l.planItems.open} of ${l.planItems.total} done` : 'no plan yet') : '—'}</td>
                    <td>{dayHm(l.startedAt)}</td>
                    <td>
                      <button type="button" className="btn" aria-expanded={!!open[l.key]} aria-controls={`loop-${l.key}`} onClick={() => setOpen((o) => ({ ...o, [l.key]: !o[l.key] }))}>
                        {open[l.key] ? 'Hide' : 'Show'} {l.steps.length} step{l.steps.length === 1 ? '' : 's'}
                      </button>
                    </td>
                  </tr>
                  {open[l.key] && (
                    <tr id={`loop-${l.key}`}>
                      <td colSpan={6}>
                        <p className="hint">Checks: <code>{l.checks}</code> · Plan: <code>{l.plan}</code>{l.worktree ? <> · Worktree: <code>{l.worktree}</code></> : null}</p>
                        <Steps l={l} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
