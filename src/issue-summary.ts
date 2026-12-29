// One-line summary of the Orca work of a task, for the collapsed Orca panel in the task header. Pure.
import type { IssueOrcaView } from './issue-view.ts';

export const PANEL_HISTORY_LIMIT = 10;

type SummaryInput = Pick<IssueOrcaView, 'visible' | 'activeCount' | 'waitingCount' | 'finishedCount' | 'lanes' | 'active' | 'history' | 'reviews'>;

/** Null when the plugin cannot read the task (render nothing). */
export function summaryLine(d: SummaryInput | null | undefined): { text: string; empty: boolean } | null {
  if (!d || !d.visible) return null;
  if (!d.active.length && !d.history.length && !d.reviews.length) return { text: 'Orca · no work for this task yet', empty: true };
  const parts = ['Orca', `${d.activeCount} working`, `${d.finishedCount + d.waitingCount} finished`];
  if (d.reviews.length) parts.push(`${d.reviews.length} review${d.reviews.length === 1 ? '' : 's'}`);
  if (d.lanes.length) parts.push(d.lanes.join(', '));
  return { text: parts.join(' · '), empty: false };
}

/** Newest `limit` history rows and how many were left out. */
export function limitHistory<T>(history: T[], limit = PANEL_HISTORY_LIMIT): { shown: T[]; more: number } {
  return { shown: history.slice(0, limit), more: Math.max(0, history.length - limit) };
}
