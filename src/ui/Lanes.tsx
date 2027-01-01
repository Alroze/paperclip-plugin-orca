// Main-menu entry and the lanes page: active Orca workers per role and per model lane for the current company.
import { Fragment, useEffect, useRef, useState } from 'react';
import { usePluginData, useHostLocation, useHostNavigation, type PluginPageProps, type PluginSidebarProps } from '@paperclipai/plugin-sdk/ui';
import type { LimitsStatus } from '../limits.ts';
import type { DailyLimitStatus, LaneStatus, LanesStatus, RoleCount, RoleKey, RoleLaneStatus } from '../lanes.ts';
import type { GroupStat, HistoryRange, LanesHistory } from '../history.ts';
import { css } from './style.ts';
import { UsageSection } from './Usage.tsx';
import { LoopsSection } from './Loops.tsx';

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
/** "Waiting: n" for a role's stat, with the oldest wait when any. */
const waitText = (r: RoleCount, at: number) => `Waiting: ${r.waiting}${r.waiting && r.oldestWaitAt !== null ? ` (oldest ${duration(at - r.oldestWaitAt)})` : ''}`;
const SHORT: Record<RoleKey, string> = { implement: 'development', review: 'review', qa: 'QA', security: 'security', plan: 'plan', detail: 'plan detail', none: 'watched' };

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
  const full = !!l.maxConcurrent && l.active !== null && l.active >= l.maxConcurrent;
  const use = l.active === null ? '?' : String(l.active);
  return (
    <tr>
      <th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)', whiteSpace: 'normal' }}>
        <code>{l.model}</code> <span className="hint">({l.agent}){l.inSettings ? '' : ', no longer in the settings'}</span>
      </th>
      <td>{l.providerName}</td>
      <td className="num">
        <span className={full ? 'full' : undefined}>{l.maxConcurrent === null ? `${use} (no cap)` : l.maxConcurrent === 0 ? `${use} (no lanes)` : `${use} / ${l.maxConcurrent}`}</span>
        {full && <span className="sr"> lane full</span>}
      </td>
      <td>{roleList(l)}</td>
      <td className="num">{l.open}</td>
    </tr>
  );
}

function RoleLanesSection({ roleLanes, cliOk, nav }: { roleLanes: RoleLaneStatus[]; cliOk: boolean; nav: ReturnType<typeof useHostNavigation> }) {
  return (
    <section className="card" aria-labelledby="orca-role-lanes">
      <h3 id="orca-role-lanes">Lanes by role</h3>
      <p className="hint">Each lane takes one worker of its role. Lane numbers are the preference order: a launch without a model takes the first free lane that fits. A backup lane is used only when no main lane's model may take the work.{cliOk ? '' : ' The Orca CLI could not be read, so which lanes are busy is unknown.'}</p>
      <div style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fill,minmax(280px,1fr))' }}>
        {roleLanes.map((r) => {
          const busy = r.lanes.filter((l) => l.busy).length;
          return (
            <div key={r.role} className="rule" style={{ alignSelf: 'start', alignContent: 'start' }} aria-labelledby={`orca-rl-${r.role}`}>
              <h4 id={`orca-rl-${r.role}`}>{r.label} <span className="hint">{r.lanes.length ? `${cliOk ? busy : '?'} of ${r.lanes.length} busy` : 'no lanes: launches refused'}</span></h4>
              {r.lanes.length > 0 && (
                <ol className="lanes" aria-label={`${r.label} lanes`}>
                  {r.lanes.map((l) => (
                    <li key={l.n}>
                      <span className="no">Lane {l.n}</span>
                      <span><code>{l.model}</code> <span className="hint">{l.providerName}{l.backup ? ', backup' : ''}</span></span>
                      <span style={{ marginLeft: 'auto' }}>{!cliOk ? <span className="muted">unknown</span> : l.busy ? <>busy: <a {...nav.linkProps(`/issues/${encodeURIComponent(l.busy.task)}`)}>{l.busy.task}</a></> : <span className="muted">free</span>}</span>
                    </li>
                  ))}
                </ol>
              )}
              {r.overflow > 0 && <p className="hint">{r.overflow} running worker{r.overflow > 1 ? 's have' : ' has'} no lane (the lanes changed since {r.overflow > 1 ? 'they' : 'it'} started).</p>}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function DailySection({ daily, resetsAt, at }: { daily: DailyLimitStatus[]; resetsAt: number; at: number }) {
  const shown = daily.filter((d) => d.limit !== null || d.used > 0);
  const limited = daily.some((d) => d.limit !== null);
  return (
    <section className="card" aria-labelledby="orca-daily">
      <h3 id="orca-daily">Daily limits</h3>
      <p className="hint">Workers the plugin launched today per provider and role, against the limit set in the settings. Failed launches do not count. Resets at 00:00 UTC (in {duration(resetsAt - at)}).</p>
      {!limited && <p className="muted">No daily limits are set.</p>}
      {shown.length > 0 && (
        <div className="scroll">
          <table>
            <caption className="sr">Launches today against the daily limit</caption>
            <thead><tr><th scope="col">Provider</th><th scope="col">Role</th><th scope="col" className="num">Today / limit</th></tr></thead>
            <tbody>
              {shown.map((d) => {
                const full = d.limit !== null && d.used >= d.limit;
                return (
                  <tr key={`${d.provider}:${d.role}`}>
                    <th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>{d.providerName}</th>
                    <td>{d.label}</td>
                    <td className="num"><span className={full ? 'full' : undefined}>{d.limit === null ? `${d.used} (no limit)` : `${d.used} / ${d.limit}`}</span>{full && <span className="sr"> limit reached</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const ageText = (ms: number) => (ms < 90_000 ? 'just now' : `${duration(ms)} ago`);
const pc = (v: number | null, d = 1) => (v === null ? 'unknown' : `${num(v, d)}%`);

function LimitsSection({ limits, daily, at }: { limits: LimitsStatus; daily: DailyLimitStatus[]; at: number }) {
  const f = limits.file;
  const cx = f.state === 'ok' ? f.codex : null;
  const capped = daily.filter((d) => d.limit !== null);
  const c = limits.claude;
  return (
    <section className="card" aria-labelledby="orca-limits">
      <h3 id="orca-limits">Subscription limits</h3>
      <p className="hint">Exact = counted by the plugin. Estimate = worked out from token use on the host or typed in by hand; neither is a figure the vendor reports.</p>

      <h4>Exact, from OmniRoute</h4>
      {f.state !== 'ok' && <p className="muted">Not available: the host status file is {f.state === 'stale' ? 'out of date' : f.state}.</p>}
      {f.state === 'ok' && (!f.omniroute || f.omniroute.keys.length === 0) && <p className="muted">{f.omniroute?.error ? `OmniRoute did not answer on the host (${f.omniroute.error}).` : 'The host status file has no OmniRoute section.'}</p>}
      {f.state === 'ok' && f.omniroute?.keys.map((k) => (
        <div key={k.label}>
          <p className="hint">Key <code>{k.label}</code> (Orca workers): spent today ${k.dailyUsd === null ? '?' : num(k.dailyUsd, 2)}, this month ${k.monthlyUsd === null ? '?' : num(k.monthlyUsd, 0)}{k.budgetPercent !== null ? `, ${num(k.budgetPercent, 0)}% of its budget` : ' (no budget set)'}. The quota below is the shared upstream account, so it includes Paperclip agents.</p>
          {k.quotas.length === 0 ? <p className="muted">No quota for Codex or Claude is shared with this key.</p> : (
            <div className="scroll">
              <table>
                <caption className="sr">Upstream subscription quota reported by OmniRoute</caption>
                <thead><tr><th scope="col">Account</th><th scope="col">Window</th><th scope="col" className="num">Used</th><th scope="col">Resets (UTC)</th></tr></thead>
                <tbody>{k.quotas.flatMap((q) => q.windows.map((w) => (
                  <tr key={`${q.provider}:${w.name}`}><th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>{q.provider === 'codex' ? 'Codex' : q.provider}{q.plan ? ` (${q.plan.replace(/_/g, ' ')})` : ''}</th><td>{w.name}</td>
                    <td className="num">{pc(w.usedPercent, 0)}</td><td>{w.resetAt === null ? '' : new Date(w.resetAt).toISOString().slice(0, 16).replace('T', ' ')}</td></tr>
                )))}</tbody>
              </table>
            </div>
          )}
        </div>
      ))}

      <h4>Codex (OpenAI), our own estimate</h4>
      {f.state === 'missing' && <p className="muted">No Codex estimate: the host status file was not found.</p>}
      {f.state === 'unreadable' && <p className="muted">No Codex estimate: the host status file could not be read ({f.error}).</p>}
      {f.state === 'stale' && <p className="muted">No Codex estimate: the host status file is out of date (written {ageText(f.ageMs)}, at {clock(f.at)}). The host timer may have stopped.</p>}
      {f.state === 'ok' && !cx && <p className="muted">The host status file has no Codex section.</p>}
      {cx && (
        <>
          <div className="scroll">
            <table>
              <caption className="sr">Codex subscription estimate</caption>
              <tbody>
                <tr><th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>Used since window start (estimate)</th><td className="num">{pc(cx.estPercent)}</td><td className="muted">{cx.windowStart ? `window from ${cx.windowStart.slice(0, 16).replace('T', ' ')} UTC` : ''}</td></tr>
                <tr><th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>Orca today (estimate)</th><td className="num"><span className={cx.orcaCapTripped ? 'full' : undefined}>{pc(cx.orcaTodayPercent)}{cx.orcaDailyCap !== null ? ` of ${num(cx.orcaDailyCap, 0)}%` : ''}</span></td>
                  <td className="muted">{cx.orcaCapTripped ? 'Orca cap reached: Codex lanes are off until 00:00 UTC' : cx.orcaCapTripped === false ? 'under the Orca cap' : ''}</td></tr>
                <tr><th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>Overall guard</th><td className="num">{cx.guardEnabled === null ? 'unknown' : cx.guardEnabled ? 'on' : 'off'}{cx.guardBudgetPercent !== null ? `, stops at ${num(cx.guardBudgetPercent, 0)}%` : ''}</td>
                  <td className="muted">{cx.guardTrippedAt ? `tripped ${cx.guardTrippedAt.slice(0, 16).replace('T', ' ')} UTC` : 'not tripped'}</td></tr>
                <tr><th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>Burn rate (estimate)</th><td className="num">{cx.ratePerHour === null ? 'unknown' : `${num(cx.ratePerHour, 2)}%/h`}</td><td className="muted" /></tr>
              </tbody>
            </table>
          </div>
          <p className="hint">Estimate from token use, updated {f.state === 'ok' ? `${clock(f.at)} (${ageText(f.ageMs)})` : ''}. Paperclip agents count in the overall figure, not in the Orca figure.</p>
        </>
      )}

      <h4>Claude (Anthropic)</h4>
      <p className="hint">OmniRoute does not report the Claude subscription: Orca's Claude workers sign in to claude.ai directly, and OmniRoute's only Anthropic connection is an API key.</p>
      {c
        ? (
          <p>
            Last reading (typed in, not live): <strong>{num(c.percent, 0)}%</strong> used, read {clock(c.at)} on {new Date(c.at).toISOString().slice(5, 10)} ({ageText(Math.max(0, at - c.at))}).
            {c.resetsAt !== null && <> Resets {new Date(c.resetsAt).toISOString().slice(0, 16).replace('T', ' ')} UTC.</>}
            {' '}Sonnet workers launched by the plugin since then: <strong>{c.sonnetSince}</strong>.
          </p>
        )
        : <p className="muted">No Claude reading set. Claude shows no usage figure the plugin can read; enter the last one in the company settings.</p>}

      <h4>Capped launches today (exact)</h4>
      {capped.length === 0
        ? <p className="muted">No daily launch limits are set.</p>
        : (
          <div className="scroll">
            <table>
              <caption className="sr">Launches today against the daily limits</caption>
              <thead><tr><th scope="col">Provider</th><th scope="col">Role</th><th scope="col" className="num">Today / limit</th></tr></thead>
              <tbody>{capped.map((d) => {
                const full = d.used >= (d.limit ?? Infinity);
                return <tr key={`${d.provider}:${d.role}`}><th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>{d.providerName}</th><td>{d.label}</td><td className="num"><span className={full ? 'full' : undefined}>{d.used} / {d.limit}</span>{full && <span className="sr"> limit reached</span>}</td></tr>;
              })}</tbody>
            </table>
          </div>
        )}
    </section>
  );
}

const RANGE_LABEL: Record<HistoryRange, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days' };
const MAX_SERIES = 7;
const num = (n: number, d = 1) => (Math.round(n * 10 ** d) / 10 ** d).toFixed(d);
const pct = (u: number | null) => (u === null ? '–' : `${Math.round(u * 100)}%`);
const bucketLabel = (ms: number, range: HistoryRange) => {
  const iso = new Date(ms).toISOString();
  return range === '24h' ? iso.slice(11, 16) : range === '7d' ? `${iso.slice(5, 10)} ${iso.slice(11, 13)}h` : iso.slice(5, 10);
};

/** Colour per model key, fixed by the model's place in the settings (not by its rank), folded into Other past seven. */
function colours(h: LanesHistory): Map<string, string> {
  const m = new Map<string, string>();
  h.models.forEach((x, i) => m.set(x.key, i < MAX_SERIES ? `var(--series-${i + 1})` : 'var(--series-8)'));
  return m;
}

function HistoryChart({ h }: { h: LanesHistory }) {
  const col = colours(h);
  const order = h.models.map((m) => m.key);
  // Series past the seventh model share the Other colour; fold them into one stack segment.
  const folded = new Map<string, { label: string; values: number[]; colour: string }>();
  for (const sm of [...h.series.models].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))) {
    const other = order.indexOf(sm.key) >= MAX_SERIES;
    const k = other ? '__other' : sm.key;
    const cur = folded.get(k) ?? { label: other ? 'Other' : sm.model, values: sm.values.map(() => 0), colour: col.get(sm.key) ?? 'var(--series-8)' };
    sm.values.forEach((v, i) => { cur.values[i]! += v; });
    folded.set(k, cur);
  }
  const series = [...folded.values()];
  const B = h.series.buckets;
  const totals = B.map((_, i) => series.reduce((t, x) => t + x.values[i]!, 0));
  const max = Math.max(1, h.series.capacity ?? 0, ...totals);
  const yMax = Math.ceil(max);
  const W = 960, H = 240, L = 34, R = 8, T = 10, Bm = 30;
  const pw = W - L - R, ph = H - T - Bm, bw = pw / B.length;
  const y = (v: number) => T + ph - (v / yMax) * ph;
  const ticks = Array.from(new Set([0, Math.round(yMax / 2), yMax]));
  const every = h.range === '24h' ? 3 : h.range === '7d' ? 4 : 5;
  if (!series.length) return <p className="muted">No launched worker was busy in the last {RANGE_LABEL[h.range]}.</p>;
  return (
    <figure style={{ margin: 0, display: 'grid', gap: 8 }}>
      <ul className="legend" aria-label="Models">
        {series.map((x) => <li key={x.label}><span className="sw" style={{ background: x.colour }} aria-hidden="true" />{x.label}</li>)}
        {h.series.capacity !== null && <li><svg width="18" height="10" aria-hidden="true"><line x1="0" y1="5" x2="18" y2="5" className="cap" style={{ stroke: 'var(--foreground)', strokeDasharray: '4 3' }} /></svg>lanes today ({h.series.capacity})</li>}
      </ul>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`Average busy lanes per ${h.series.bucketMs >= 86_400_000 ? 'day' : `${h.series.bucketMs / 3_600_000} hours`} over the last ${RANGE_LABEL[h.range]}, stacked by model. The tables below have the numbers.`}>
        {ticks.map((t) => <g key={t}><line className="grid" x1={L} x2={W - R} y1={y(t)} y2={y(t)} /><text x={L - 6} y={y(t) + 4} textAnchor="end">{t}</text></g>)}
        {B.map((b, i) => {
          let acc = 0;
          return (
            <g key={b.start}>
              {series.map((x) => {
                const v = x.values[i]!;
                if (v <= 0) return null;
                const y0 = y(acc), y1 = y(acc + v);
                acc += v;
                return <rect key={x.label} x={L + i * bw + 1} width={Math.max(1, bw - 2)} y={y1} height={Math.max(0.5, y0 - y1)} fill={x.colour} stroke="var(--background)" strokeWidth={1} />;
              })}
              <rect className="hit" x={L + i * bw} width={bw} y={T} height={ph}>
                <title>{`${bucketLabel(b.start, h.range)} to ${bucketLabel(b.end, h.range)} UTC\n${series.map((x) => `${x.label}: ${num(x.values[i]!, 2)}`).join('\n')}\nTotal: ${num(totals[i]!, 2)} busy lanes`}</title>
              </rect>
              {i % every === 0 && <text x={L + i * bw + bw / 2} y={H - Bm + 14} textAnchor="middle">{bucketLabel(b.start, h.range)}</text>}
            </g>
          );
        })}
        {h.series.capacity !== null && <line className="cap" x1={L} x2={W - R} y1={y(h.series.capacity)} y2={y(h.series.capacity)} />}
        <text x={L} y={H - 2}>UTC</text>
        <text x={W - R} y={H - 2} textAnchor="end">average busy lanes per bucket</text>
      </svg>
    </figure>
  );
}

function StatCells({ g }: { g: GroupStat }) {
  return <>
    <td className="num">{g.capacity ?? '–'}</td><td className="num">{num(g.avgBusy, 2)}</td><td className="num">{pct(g.utilization)}</td>
    <td className="num">{g.peak}</td><td className="num">{g.launches}</td><td className="num">{num(g.workerHours)}</td>
  </>;
}
const STAT_HEAD = ['Lanes', 'Avg busy', 'Use', 'Peak', 'Launches', 'Worker-hours'];

function HistorySection({ companyId }: { companyId: string }) {
  const [range, setRange] = useState<HistoryRange>('24h');
  const q = usePluginData<LanesHistory>('lanes-history', { companyId, range });
  const h = q.data && q.data.range === range ? q.data : null;
  const head = (first: string[]) => <thead><tr>{first.map((x) => <th scope="col" key={x}>{x}</th>)}{STAT_HEAD.map((x) => <th scope="col" className="num" key={x}>{x}</th>)}</tr></thead>;
  return (
    <section className="card" aria-labelledby="orca-history">
      <div className="row spread">
        <h3 id="orca-history">History</h3>
        <div className="seg" role="group" aria-label="Time range">
          {(['24h', '7d', '30d'] as HistoryRange[]).map((r) => <button type="button" key={r} aria-pressed={range === r} onClick={() => setRange(r)}>{r}</button>)}
        </div>
      </div>
      <p className="hint">Busy time of the workers the plugin launched: from launch until the watch saw the worker finish (or until it was closed, or now). Avg busy = worker-hours / hours in the range. Use = avg busy / lanes. Lanes come from today's settings ({h?.lanesSet === false ? 'max at once, since role lanes are not set' : 'role lanes'}), applied to the whole range. Times are UTC.</p>
      {q.error && <div className="banner error" role="alert">Could not load the history: {q.error.message}</div>}
      {!h && !q.error && <p className="hint" role="status">Loading…</p>}
      {h && (
        <>
          <HistoryChart h={h} />
          <div className="scroll">
            <table>
              <caption className="sr">Lane use per model over the last {RANGE_LABEL[h.range]}</caption>
              {head(['Model', 'Provider'])}
              <tbody>
                {h.models.filter((m) => m.inSettings || m.workerHours > 0 || m.launches > 0).map((m) => (
                  <tr key={m.key}>
                    <th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)', whiteSpace: 'normal' }}><code>{m.model}</code>{m.inSettings ? '' : <span className="hint"> (no longer in the settings)</span>}
                      {m.topRoles.length > 0 && <div className="hint">{m.topRoles.slice(0, 3).map((r) => `${SHORT[r.role]} ${num(r.hours)} h`).join(', ')}</div>}</th>
                    <td>{m.providerName}</td>
                    <StatCells g={m} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="scroll">
            <table>
              <caption className="sr">Lane use per role and per role lane set</caption>
              {head(['Role', 'Model'])}
              <tbody>
                {h.roles.map((r) => (
                  <Fragment key={r.key}>
                    <tr className="prov"><td>{r.label}</td><td>all</td><StatCells g={r} /></tr>
                    {h.roleModels.filter((x) => x.role === r.key).map((x) => (
                      <tr key={x.key} className="model"><td>{x.providerName}</td><td><code>{x.model}</code></td><StatCells g={x} /></tr>
                    ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <div className="scroll">
            <table>
              <caption className="sr">Lane use per provider</caption>
              {head(['Provider'])}
              <tbody>{h.providers.map((p) => <tr key={p.key}><th scope="row" style={{ fontWeight: 500, color: 'var(--foreground)' }}>{p.label}</th><StatCells g={p} /></tr>)}</tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

interface ChangeView { id: string; at: number; agentId: string; tool: string; issueIdentifier: string; oldValue: string; newValue: string; reason: string; commented: boolean }
/** The last 20 capacity changes the CEO made with orca_lanes_adjust or agent_runs_adjust. */
function CapacitySection({ companyId, nav }: { companyId: string; nav: ReturnType<typeof useHostNavigation> }) {
  const q = usePluginData<{ changes: ChangeView[] }>('capacity-changes', { companyId });
  const rows = q.data?.changes ?? [];
  return (
    <section className="card" aria-labelledby="orca-capacity">
      <h3 id="orca-capacity">Capacity changes</h3>
      <p className="hint">The last 20 changes the CEO made to lanes or run limits. Each one is also a comment on its task. Lanes set this way stay in force until you save different lanes in the Orca settings.</p>
      {q.error && <div className="banner error" role="alert">Could not load capacity changes: {q.error.message}</div>}
      {!q.error && rows.length === 0 && <p className="muted">{q.loading ? 'Loading…' : 'No capacity changes yet.'}</p>}
      {rows.length > 0 && (
        <div className="scroll">
          <table>
            <caption className="sr">Recent capacity changes, newest first</caption>
            <thead><tr><th scope="col">When</th><th scope="col">Change</th><th scope="col">Task</th><th scope="col">Reason</th></tr></thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id}>
                  <td>{new Date(c.at).toISOString().slice(0, 16).replace('T', ' ')}</td>
                  <td><code>{c.oldValue}</code> to <code>{c.newValue}</code></td>
                  <td><a {...nav.linkProps(`/issues/${encodeURIComponent(c.issueIdentifier)}`)}>{c.issueIdentifier}</a>{c.commented ? '' : ' (no comment posted)'}</td>
                  <td>{c.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

type TabId = 'lanes' | 'loops' | 'usage' | 'history' | 'capacity';
const TABS: { id: TabId; label: string }[] = [
  { id: 'lanes', label: 'Lanes now' }, { id: 'loops', label: 'Check loops' }, { id: 'usage', label: 'Usage and cost' },
  { id: 'history', label: 'History' }, { id: 'capacity', label: 'Capacity changes' },
];
const TAB_KEY = 'orca-bridge-tab';
const initialTab = (): TabId => { try { const v = globalThis.localStorage?.getItem(TAB_KEY); return TABS.some((t) => t.id === v) ? v as TabId : 'lanes'; } catch { return 'lanes'; } };

export function OrcaLanesPage({ context }: PluginPageProps) {
  const companyId = context.companyId ?? '';
  const nav = useHostNavigation();
  const [tab, setTabState] = useState<TabId>(initialTab);
  const setTab = (t: TabId) => { setTabState(t); try { globalThis.localStorage?.setItem(TAB_KEY, t); } catch { /* private mode */ } };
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
      <div className="orca-tabs" role="tablist" aria-label="Orca bridge views">
        {TABS.map((t) => (
          <button key={t.id} type="button" role="tab" id={`orca-tab-${t.id}`} aria-selected={tab === t.id} aria-controls={`orca-panel-${t.id}`} tabIndex={tab === t.id ? 0 : -1}
            className={`orca-tab${tab === t.id ? ' on' : ''}`} onClick={() => setTab(t.id)}
            onKeyDown={(e) => { const i = TABS.findIndex((x) => x.id === tab); const n = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (n) { e.preventDefault(); const next = TABS[(i + n + TABS.length) % TABS.length]!.id; setTab(next); document.getElementById(`orca-tab-${next}`)?.focus(); } }}>
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`orca-panel-${tab}`} aria-labelledby={`orca-tab-${tab}`}>
      {tab === 'lanes' && (<>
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
                <li className="stat" key={r.role} aria-label={`${r.label}: ${r.active === null ? 'unknown' : r.active} active, ${r.open} open${r.role !== 'none' ? `, ${waitText(r, d.generatedAt)}` : ''}`}>
                  <span className="n" aria-hidden="true">{r.active === null ? '?' : r.active}</span>
                  <span className="l" aria-hidden="true">{r.label}</span>
                  <span className="hint" aria-hidden="true">{r.open} open</span>
                  {r.role !== 'none' && <span className="hint" aria-hidden="true" title="Tasks whose launch was refused for lack of a free lane; the plugin wakes them in order as lanes free">{waitText(r, d.generatedAt)}</span>}
                </li>
              ))}
            </ul>
          </section>

          <section className="card" aria-labelledby="orca-by-lane">
            <h3 id="orca-by-lane">Model lanes</h3>
            <p className="hint">Active against the cap, company-wide{d.roleLanes ? ' (with role lanes set, the cap is the model\'s lanes across every role)' : ''}. Only workers the plugin launched count against a lane. Open counts every worker not yet closed, finished ones included.</p>
            <div className="scroll">
              <table>
                <caption className="sr">Active workers per model lane</caption>
                <thead><tr><th scope="col">Model</th><th scope="col">Provider</th><th scope="col" className="num">Active / cap</th><th scope="col">Doing</th><th scope="col" className="num">Open</th></tr></thead>
                <tbody>{d.lanes.map((l) => <LaneRow key={l.key} l={l} />)}</tbody>
              </table>
            </div>
          </section>

          {d.roleLanes && <RoleLanesSection roleLanes={d.roleLanes} cliOk={d.cli.ok} nav={nav} />}
          <DailySection daily={d.daily} resetsAt={d.dailyResetsAt} at={d.generatedAt} />
          {d.limits && <LimitsSection limits={d.limits} daily={d.daily} at={d.generatedAt} />}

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
      </>)}
      {tab === 'loops' && <LoopsSection companyId={companyId} nav={nav} />}
      {tab === 'usage' && <UsageSection companyId={companyId} />}
      {tab === 'history' && <HistorySection companyId={companyId} />}
      {tab === 'capacity' && <CapacitySection companyId={companyId} nav={nav} />}
      </div>
    </section>
  );
}
