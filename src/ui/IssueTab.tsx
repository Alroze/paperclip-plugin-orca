// The "Orca" tab on the task page: Orca work for this task. Read only.
import { usePluginData, type PluginDetailTabProps } from '@paperclipai/plugin-sdk/ui';
import type { IssueOrcaView } from '../issue-view.ts';
import { OrcaSections, useIssueRefresh, count, when, clock } from './OrcaShared.tsx';
import { css } from './style.ts';

export function OrcaIssueTab({ context }: PluginDetailTabProps) {
  const companyId = context.companyId ?? '';
  const issueId = context.entityId;
  const q = usePluginData<IssueOrcaView>('issue-orca', { companyId, issueId });
  useIssueRefresh(() => q.refresh(), !!companyId && !!issueId);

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
        <OrcaSections d={d} history={d.history} idp="orca-tab" />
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
