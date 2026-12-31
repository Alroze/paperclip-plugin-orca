// Usage and cost of Orca workers on the Orca bridge page. Read only; the figures come from the Usage Pricing plugin.
import { useState } from 'react';
import { usePluginData } from '@paperclipai/plugin-sdk/ui';
import type { Totals, UsageGroup, UsageView } from '../usage/view.ts';
import { usd, tokens, when } from './OrcaShared.tsx';

type By = 'lanes' | 'models' | 'roles';
const BY: [By, string, string][] = [['lanes', 'By lane', 'Lane'], ['models', 'By model', 'Model'], ['roles', 'By role', 'Role']];

const Cells = ({ t }: { t: Totals }) => <>
  <td className="num">{tokens(t.input + t.cached)}</td><td className="num">{tokens(t.output)}</td>
  <td className="num">{usd(t.billedCents)}</td><td className="num">{usd(t.notionalCents)}</td>
</>;

export function UsageSection({ companyId }: { companyId: string }) {
  const q = usePluginData<UsageView>('usage', { companyId });
  const [by, setBy] = useState<By>('lanes');
  const d = q.data;
  const row = (g: UsageGroup) => (
    <tr key={g.key}>
      <th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)', whiteSpace: 'normal' }}>{by === 'models' && g.key !== 'total' ? <code>{g.label}</code> : g.label}{g.week.estimated ? <span className="hint"> (includes split requests)</span> : null}</th>
      <Cells t={g.today} /><Cells t={g.week} />
    </tr>
  );
  return (
    <section className="card" aria-labelledby="orca-usage">
      <div className="row spread">
        <h3 id="orca-usage">Usage and cost</h3>
        <div className="seg" role="group" aria-label="Group usage by">
          {BY.map(([key, label]) => <button type="button" key={key} aria-pressed={by === key} onClick={() => setBy(key)}>{label}</button>)}
        </div>
      </div>
      <p className="hint">Estimates, not an invoice. Billed is the gateway cost of orca-* combo and Codex workers. API equivalent is the list price of Claude subscription usage, which is not billed. Today is the UTC day; 7 days includes today.</p>
      {q.error && <div className="banner error" role="alert">Could not load usage: {q.error.message}</div>}
      {!d && !q.error && <p className="hint" role="status">Loading…</p>}
      {d && d.updatedAt === null && <p className="muted">No usage reported yet. The Usage Pricing plugin reports it every 15 minutes.</p>}
      {d && d.updatedAt !== null && (
        <>
          <div className="scroll">
            <table>
              <caption className="sr">Tokens and cost of Orca workers, today and over 7 days</caption>
              <thead>
                <tr><th scope="col" rowSpan={2}>{BY.find((x) => x[0] === by)![2]}</th><th scope="colgroup" colSpan={4} className="c">Today</th><th scope="colgroup" colSpan={4} className="c">7 days</th></tr>
                <tr>{[0, 1].flatMap((i) => ['Input', 'Output', 'Billed', 'API equivalent'].map((h) => <th scope="col" className="num" key={`${i}${h}`}>{h}</th>))}</tr>
              </thead>
              <tbody>{d[by].map(row)}{row(d.total)}</tbody>
            </table>
          </div>
          <p className="hint">Updated {when(d.updatedAt)}. Of {d.workers} workers: {d.unknownWorkers} with usage unknown (their model cannot be measured), {d.withoutUsage} with none reported yet.{d.total.week.unpriced ? ` ${d.total.week.unpriced} requests had no price and count as $0.` : ''}</p>
        </>
      )}
    </section>
  );
}
