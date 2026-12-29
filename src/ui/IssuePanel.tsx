// The "Orca" panel in the task header (taskDetailView slot, used by the chat layout where tabs are hidden). Collapsed by default, read only.
import { useState } from 'react';
import { usePluginData, type PluginDetailTabProps } from '@paperclipai/plugin-sdk/ui';
import type { IssueOrcaView } from '../issue-view.ts';
import { limitHistory, summaryLine } from '../issue-summary.ts';
import { OrcaSections, useIssueRefresh, clock } from './OrcaShared.tsx';
import { css } from './style.ts';

const OPEN_KEY = 'orca-issue-panel-open';
const readOpen = (): boolean => { try { return window.localStorage.getItem(OPEN_KEY) === '1'; } catch { return false; } };
const writeOpen = (v: boolean) => { try { window.localStorage.setItem(OPEN_KEY, v ? '1' : '0'); } catch { /* storage unavailable: not remembered */ } };

export function OrcaIssuePanel({ context }: PluginDetailTabProps) {
  const companyId = context.companyId ?? '';
  const issueId = context.entityId;
  const q = usePluginData<IssueOrcaView>('issue-orca', { companyId, issueId });
  const [open, setOpen] = useState(readOpen);
  useIssueRefresh(() => q.refresh(), !!companyId && !!issueId);

  const d = q.data;
  const line = summaryLine(d);
  if (!companyId || !issueId || !d || !line) return null;
  const toggle = () => { const v = !open; setOpen(v); writeOpen(v); };
  const { shown, more } = limitHistory(d.history);
  return (
    <section className="orca" aria-label="Orca work for this task" style={{ padding: 0 }}>
      <style>{css}</style>
      <div className="row spread">
        <p className={line.empty ? 'muted' : undefined} style={{ margin: 0 }} role="status">{line.text}</p>
        {!line.empty && (
          <button type="button" className="btn small" onClick={toggle} aria-expanded={open} aria-controls="orca-panel-body">{open ? 'Hide' : 'Show'}</button>
        )}
      </div>
      {open && !line.empty && (
        <div id="orca-panel-body">
          {!d.cli.ok && <div className="banner info" role="status">The Orca CLI could not be read, so which workers are running is a best guess.</div>}
          <OrcaSections d={d} history={shown} idp="orca-panel" />
          {more > 0 && <p className="hint">{more} more finished worker{more === 1 ? '' : 's'} not shown. The Orca tab (classic layout) lists them.</p>}
          <p className="hint">Updated {clock(d.generatedAt)}. Refreshes every 20 seconds while this tab is visible.</p>
        </div>
      )}
    </section>
  );
}
