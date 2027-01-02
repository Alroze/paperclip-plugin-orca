// Company settings: providers and roles, worker lanes and caps, review rules, cleanup. One screen.
import { useEffect, useMemo, useState } from 'react';
import { usePluginData, useHostNavigation, type PluginPageProps, type PluginSettingsPageProps } from '@paperclipai/plugin-sdk/ui';
import { AGENTS, DEFAULTS, ROLES, ROLE_NAMES, capacityOf, entryKey, mkey, proposeLanes, providerOf, rolesOf, validateSettings, type ModelEntry, type Provider, type ReviewRule, type Role, type RoleLanes, type Settings } from '../config.ts';
import type { Catalog } from '../catalog.ts';
import { loadSettings, saveSettings } from './api.ts';
import { css } from './style.ts';


const ROLE_LABEL: Record<Role, string> = { implement: 'Implement', review: 'Review', qa: 'QA', security: 'Security', plan: 'Plan', detail: 'Plan detail' };
const CUSTOM = '__custom__';
type Draft = Settings;

const withRoles = (e: ModelEntry, roles: Role[] | undefined): ModelEntry => { const { roles: _drop, ...rest } = e; return roles ? { ...rest, roles } : rest; };
const sameRoles = (a: Role[], b: Role[]) => a.length === b.length && a.every((r) => b.includes(r));
const sortRoles = (r: Role[]) => ROLES.filter((x) => r.includes(x));

function RoleBoxes({ value, inherited, onChange, label }: { value: Role[]; inherited?: boolean; onChange: (r: Role[]) => void; label: string }) {
  return <>{ROLES.map((r) => (
    <td className="c" key={r}>
      <input type="checkbox" className={inherited ? 'inh' : undefined} checked={value.includes(r)} aria-label={`${label}: ${ROLE_LABEL[r]}`}
        onChange={(e) => onChange(sortRoles(e.target.checked ? [...value, r] : value.filter((x) => x !== r)))} />
    </td>
  ))}</>;
}

function ModelRow({ s, i, catalog, set }: { s: Draft; i: number; catalog: Catalog | undefined; set: (f: (d: Draft) => Draft) => void }) {
  const m = s.models[i]!;
  const eff = rolesOf(s, m);
  const known = (catalog?.models ?? []).filter((c) => c.agent === m.agent);
  const isListed = known.some((c) => c.model === m.model);
  const [custom, setCustom] = useState(!isListed && m.model !== '');
  const patch = (p: Partial<ModelEntry>) => set((d) => ({ ...d, models: d.models.map((x, j) => (j === i ? { ...x, ...p } : x)) }));
  const label = `${m.model || 'new model'}`;
  return (
    <tr className="model">
      <td>
        <div className="row">
          {custom
            ? <input type="text" value={m.model} placeholder="model id" aria-label="Model id" onChange={(e) => patch({ model: e.target.value.trim() })} />
            : (
              <select value={isListed ? m.model : ''} aria-label="Model" onChange={(e) => {
                if (e.target.value === CUSTOM) { setCustom(true); return; }
                const c = known.find((k) => k.model === e.target.value);
                patch({ model: e.target.value, ...(c ? { provider: c.provider } : {}) });
              }}>
                <option value="" disabled>Choose a model</option>
                {known.map((c) => <option key={c.model} value={c.model}>{c.model}</option>)}
                <option value={CUSTOM}>Other (type it)…</option>
              </select>
            )}
          <select value={m.agent} aria-label={`${label}: launched with`} onChange={(e) => patch({ agent: e.target.value })}>
            {AGENTS.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </div>
      </td>
      <td>
        <select value={m.provider} aria-label={`${label}: provider`} onChange={(e) => patch({ provider: e.target.value })}>
          {s.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </td>
      <RoleBoxes label={label} value={eff} inherited={!m.roles} onChange={(r) => patch(withRoles(m, sameRoles(r, providerOf(s, m.provider)?.roles ?? []) ? undefined : r))} />
      <td>{s.lanes
        ? <span className="hint" title="Role lanes are set, so the lanes decide how many run at once">{capacityOf(s, entryKey(m))} (lanes)</span>
        : <input type="number" min={1} value={m.maxConcurrent ?? ''} placeholder="no cap" aria-label={`${label}: most at once`}
        onChange={(e) => { const n = Number(e.target.value); set((d) => ({ ...d, models: d.models.map((x, j) => { if (j !== i) return x; const { maxConcurrent: _drop, ...rest } = x; return Number.isInteger(n) && n >= 1 ? { ...rest, maxConcurrent: n } : rest; }) })); }} />}</td>
      <td>
        <select value={m.sensitive} aria-label={`${label}: sensitive data`} onChange={(e) => patch({ sensitive: e.target.value === 'allowed' ? 'allowed' : 'never' })}>
          <option value="allowed">Allowed</option><option value="never">Never</option>
        </select>
      </td>
      <td>
        <div className="row">
          <button type="button" className="btn small" aria-label={`Move ${label} up`} disabled={i === 0} onClick={() => set((d) => { const a = [...d.models]; [a[i - 1], a[i]] = [a[i]!, a[i - 1]!]; return { ...d, models: a }; })}>↑</button>
          <button type="button" className="btn small" aria-label={`Move ${label} down`} disabled={i === s.models.length - 1} onClick={() => set((d) => { const a = [...d.models]; [a[i + 1], a[i]] = [a[i]!, a[i + 1]!]; return { ...d, models: a }; })}>↓</button>
          <button type="button" className="btn small" aria-label={`Remove ${label}`} onClick={() => set((d) => ({ ...d, models: d.models.filter((_, j) => j !== i) }))}>Remove</button>
        </div>
      </td>
    </tr>
  );
}

function LanesCard({ s, catalog, set }: { s: Draft; catalog: Catalog | undefined; set: (f: (d: Draft) => Draft) => void }) {
  const orphan = s.models.map((m, i) => ({ m, i })).filter(({ m }) => !s.providers.some((p) => p.id === m.provider));
  return (
    <section className="card" aria-labelledby="orca-lanes">
      <h3 id="orca-lanes">Providers, models and roles</h3>
      <p className="hint">A provider is the vendor behind a model. Its roles apply to all its models; tick a box on a model to override them (greyed boxes are inherited). A launch is refused unless the model has the role. Order is the preference order for QA and security workers. "Never" keeps statements, personal data and secrets away from that model. Max at once is company-wide; blank means no cap. Once role lanes are set (below), the lanes decide it instead. Workers per day limits a provider's launches for each role (0 = no limit).</p>
      <div className="scroll">
        <table>
          <thead><tr><th>Provider / model and launcher</th><th>Provider</th>{ROLES.map((r) => <th className="c" key={r}>{ROLE_LABEL[r]}</th>)}<th>Max at once</th><th>Sensitive data</th><th><span className="sr">Actions</span></th></tr></thead>
          <tbody>
            {s.providers.map((p, pi) => (
              <ProviderBlock key={p.id + pi} s={s} p={p} pi={pi} catalog={catalog} set={set} />
            ))}
            {orphan.map(({ i }) => <ModelRow key={`o${i}`} s={s} i={i} catalog={catalog} set={set} />)}
          </tbody>
        </table>
      </div>
      <div className="row"><button type="button" className="btn" onClick={() => set((d) => ({ ...d, providers: [...d.providers, { id: `provider-${d.providers.length + 1}`, name: 'New provider', roles: [] }] }))}>Add provider</button></div>
    </section>
  );
}

function ProviderBlock({ s, p, pi, catalog, set }: { s: Draft; p: Provider; pi: number; catalog: Catalog | undefined; set: (f: (d: Draft) => Draft) => void }) {
  const patch = (x: Partial<Provider>) => set((d) => ({ ...d, providers: d.providers.map((y, j) => (j === pi ? { ...y, ...x } : y)) }));
  const rows = s.models.map((m, i) => ({ m, i })).filter(({ m }) => m.provider === p.id);
  return (
    <>
      <tr className="prov">
        <td><input type="text" value={p.name} aria-label={`Provider ${p.id} name`} onChange={(e) => patch({ name: e.target.value })} /></td>
        <td className="muted">{p.id}</td>
        <RoleBoxes label={`Provider ${p.name}`} value={p.roles} onChange={(r) => patch({ roles: r })} />
        <td /><td />
        <td>
          <div className="row">
            <button type="button" className="btn small" onClick={() => set((d) => ({ ...d, models: [...d.models, { agent: 'claude', model: '', provider: p.id, sensitive: 'never' }] }))}>Add model</button>
            <button type="button" className="btn small" disabled={rows.length > 0} title={rows.length ? 'Move or remove its models first' : undefined} onClick={() => set((d) => ({ ...d, providers: d.providers.filter((_, j) => j !== pi) }))}>Remove</button>
          </div>
        </td>
      </tr>
      <DailyLimitsRow s={s} p={p} pi={pi} set={set} />
      {rows.map(({ i }) => <ModelRow key={`m${i}`} s={s} i={i} catalog={catalog} set={set} />)}
    </>
  );
}

/** The roles a provider can take: its own roles plus any role one of its models has. */
const providerRoles = (s: Draft, p: Provider): Role[] => ROLES.filter((r) => p.roles.includes(r) || s.models.some((m) => m.provider === p.id && rolesOf(s, m).includes(r)));

function DailyLimitsRow({ s, p, pi, set }: { s: Draft; p: Provider; pi: number; set: (f: (d: Draft) => Draft) => void }) {
  const can = providerRoles(s, p);
  const setLimit = (r: Role, n: number) => set((d) => ({ ...d, providers: d.providers.map((y, j) => {
    if (j !== pi) return y;
    const { dailyLimits: _drop, ...rest } = y;
    const next = { ...(y.dailyLimits ?? {}) };
    if (Number.isInteger(n) && n >= 1) next[r] = n; else delete next[r];
    return Object.keys(next).length ? { ...rest, dailyLimits: next } : rest;
  }) }));
  if (!can.length) return null;
  return (
    <tr className="limits">
      <td colSpan={2}><span className="hint" id={`orca-dl-${pi}`}>Workers per day for this role. 0 = no limit. Resets 00:00 UTC.</span></td>
      {ROLES.map((r) => (
        <td className="c" key={r}>
          {can.includes(r)
            ? <input type="number" min={0} step={1} value={p.dailyLimits?.[r] ?? 0} aria-label={`${p.name}: ${ROLE_LABEL[r]} workers per day (0 = no limit)`} aria-describedby={`orca-dl-${pi}`}
                onChange={(e) => setLimit(r, Math.floor(Number(e.target.value)))} />
            : null}
        </td>
      ))}
      <td /><td /><td />
    </tr>
  );
}

const emptyLanes = (): RoleLanes => ({ implement: [], review: [], qa: [], security: [], plan: [], detail: [] });

function RoleLanesCards({ s, set, say }: { s: Draft; set: (f: (d: Draft) => Draft) => void; say: (text: string) => void }) {
  const label = (k: string) => { const e = s.models.find((m) => entryKey(m) === k); return e ? `${e.model} (${providerOf(s, e.provider)?.name ?? e.provider})` : `${k} (not listed)`; };
  const totals = s.lanes ? [...new Set(ROLES.flatMap((r) => s.lanes![r].map((l) => l.model)))].map((k) => `${label(k)} ${capacityOf(s, k)}`) : [];
  const patch = (r: Role, f: (l: RoleLanes[Role]) => RoleLanes[Role]) => set((d) => ({ ...d, lanes: { ...(d.lanes ?? emptyLanes()), [r]: f((d.lanes ?? emptyLanes())[r]) } }));
  return (
    <>
      <section className="card" aria-labelledby="orca-role-lanes">
        <h3 id="orca-role-lanes">Lanes per role</h3>
        <p className="hint">A lane is one worker at a time for one role. Each role has its own numbered lanes; the number is the preference order. A launch without a model gets the first free lane that fits (role, data rule, independence, daily limit). A model runs as many workers of a role as it has lanes in that role. A role with no lanes takes no launches.</p>
        <label className="row" title="A build round splits the plan's file groups across this many sub-agents at most, each on its own copy of the worktree, then runs the checks once. A development lane may set its own number below.">
          Sub-agents per build round <input type="number" min={1} max={8} step={1} style={{ width: 56 }} value={s.subagents ?? 1} aria-label="Sub-agents per build round (default for development lanes)"
            onChange={(e) => set((d) => ({ ...d, subagents: Math.min(8, Math.max(1, Math.floor(Number(e.target.value)) || 1)) }))} />
          <span className="hint">1 = the round works alone. Development lanes without their own number use this.</span>
        </label>
        {s.lanes
          ? <>
              <p><strong>Per model, all roles:</strong> {totals.length ? totals.join(' · ') : 'no lanes yet'}</p>
              <div className="row"><button type="button" className="btn" onClick={() => { set((d) => ({ ...d, lanes: null })); say('Lanes removed from the draft. After saving, each model\'s Max at once caps it again.'); }}>Stop using lanes</button></div>
            </>
          : <>
              <p className="muted">Lanes are not set: each model's Max at once caps it, across all roles.</p>
              <div className="row">
                <button type="button" className="btn primary" onClick={() => { set((d) => ({ ...d, lanes: proposeLanes(d) })); say('Proposed lanes loaded from today\'s caps. Check them, then Save to start using them.'); }}>Propose lanes from today's caps</button>
                <button type="button" className="btn" onClick={() => set((d) => ({ ...d, lanes: emptyLanes() }))}>Start with empty lanes</button>
              </div>
            </>}
      </section>
      {s.lanes && ROLES.map((r) => {
        const lanes = s.lanes![r];
        const options = s.models.filter((m) => rolesOf(s, m).includes(r));
        return (
          <section className="card" key={r} aria-labelledby={`orca-lanes-${r}`}>
            <div className="row spread">
              <h3 id={`orca-lanes-${r}`}>{ROLE_NAMES[r]} lanes <span className="hint">({lanes.length})</span></h3>
              <button type="button" className="btn small" disabled={!options.length} title={options.length ? undefined : `No model has the ${r} role`}
                onClick={() => patch(r, (l) => [...l, { model: entryKey(options[0]!) }])}>Add lane</button>
            </div>
            {!lanes.length && <p className="muted">No {ROLE_NAMES[r].toLowerCase()} lanes: {r} launches are refused.</p>}
            {lanes.length > 0 && <p className="hint" id={`orca-backup-${r}`}>Backup: used only when no main lane's model may take the work (role, data rule, independence, daily limit). Busy main lanes do not open it; the work waits.</p>}
            {lanes.length > 0 && (
              <ol className="lanes">
                {lanes.map((l, i) => (
                  <li key={i}>
                    <span className="no">Lane {i + 1}</span>
                    <select value={l.model} aria-label={`${ROLE_NAMES[r]} lane ${i + 1}: model`} onChange={(e) => patch(r, (x) => x.map((y, j) => (j === i ? { ...y, model: e.target.value } : y)))}>
                      {!options.some((m) => entryKey(m) === l.model) && <option value={l.model}>{label(l.model)}, no {r} role</option>}
                      {options.map((m) => <option key={entryKey(m)} value={entryKey(m)}>{label(entryKey(m))}</option>)}
                    </select>
                    <label className="row" style={{ gap: 4 }} title="Used only when no main lane's model may take the work (role, data, independence, daily limit). Busy main lanes do not open it.">
                      <input type="checkbox" checked={!!l.backup} aria-describedby={`orca-backup-${r}`} onChange={(e) => patch(r, (x) => x.map((y, j) => (j === i ? (e.target.checked ? { ...y, backup: true } : (({ backup: _b, ...rest }) => rest)(y)) : y)))} /> Backup
                    </label>
                    {r === 'implement' && (
                      <label className="row" style={{ gap: 4 }} title={`Sub-agents a build round on this lane may run at once, one per file group of the plan. Empty: the plugin setting (${s.subagents ?? 1}).`}>
                        Sub-agents
                        <input type="number" min={1} max={8} step={1} style={{ width: 56 }} value={l.subagents ?? ''} placeholder={String(s.subagents ?? 1)} aria-label={`${ROLE_NAMES[r]} lane ${i + 1}: sub-agents`}
                          onChange={(e) => { const v = Number(e.target.value); patch(r, (x) => x.map((y, j) => (j !== i ? y : e.target.value === '' || !Number.isInteger(v) || v < 1 || v > 8 ? (({ subagents: _s, ...rest }) => rest)(y) : { ...y, subagents: v }))); }} />
                      </label>
                    )}
                    <span className="row" style={{ marginLeft: 'auto' }}>
                      <button type="button" className="btn small" aria-label={`Move ${ROLE_NAMES[r]} lane ${i + 1} up`} disabled={i === 0} onClick={() => patch(r, (x) => { const a = [...x]; [a[i - 1], a[i]] = [a[i]!, a[i - 1]!]; return a; })}>↑</button>
                      <button type="button" className="btn small" aria-label={`Move ${ROLE_NAMES[r]} lane ${i + 1} down`} disabled={i === lanes.length - 1} onClick={() => patch(r, (x) => { const a = [...x]; [a[i + 1], a[i]] = [a[i]!, a[i + 1]!]; return a; })}>↓</button>
                      <button type="button" className="btn small" aria-label={`Remove ${ROLE_NAMES[r]} lane ${i + 1}`} onClick={() => patch(r, (x) => x.filter((_, j) => j !== i))}>Remove</button>
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        );
      })}
    </>
  );
}

function RulesCard({ s, set }: { s: Draft; set: (f: (d: Draft) => Draft) => void }) {
  const label = (k: string) => { const e = s.models.find((m) => entryKey(m) === k); return e ? `${e.model} (${providerOf(s, e.provider)?.name ?? e.provider})` : k; };
  const patch = (i: number, f: (r: ReviewRule) => ReviewRule) => set((d) => ({ ...d, reviewRules: d.reviewRules.map((r, j) => (j === i ? f(r) : r)) }));
  return (
    <section className="card" aria-labelledby="orca-rules">
      <h3 id="orca-rules">Who reviews what</h3>
      <p className="hint">Work done by the chosen model or provider may only be reviewed by the listed models, preferred first. A reviewer never shares the model or the provider of the work, whatever is listed here; QA and security workers follow the same rule against every implementer on the task. A model rule beats a provider rule, which beats "any work".</p>
      {s.reviewRules.map((r, i) => (
        <div className="rule" key={i}>
          <div className="row">
            <label>Work done by{' '}
              <select value={r.implementer} aria-label={`Rule ${i + 1}: work done by`} onChange={(e) => patch(i, (x) => ({ ...x, implementer: e.target.value }))}>
                <option value="any">Any work</option>
                <optgroup label="Provider">{s.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</optgroup>
                <optgroup label="Model">{s.models.map((m) => <option key={entryKey(m)} value={entryKey(m)}>{label(entryKey(m))}</option>)}</optgroup>
              </select>
            </label>
            <button type="button" className="btn small" onClick={() => set((d) => ({ ...d, reviewRules: d.reviewRules.filter((_, j) => j !== i) }))}>Remove rule</button>
          </div>
          <ol style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 6 }}>
            {r.reviewers.map((rv, k) => (
              <li key={k}>
                <div className="row">
                  <select value={rv} aria-label={`Rule ${i + 1}: reviewer ${k + 1}`} onChange={(e) => patch(i, (x) => ({ ...x, reviewers: x.reviewers.map((y, n) => (n === k ? e.target.value : y)) }))}>
                    {!s.models.some((m) => entryKey(m) === rv) && <option value={rv}>{rv} (not listed)</option>}
                    {s.models.map((m) => <option key={entryKey(m)} value={entryKey(m)}>{label(entryKey(m))}</option>)}
                  </select>
                  <span className="hint">{k === 0 ? 'preferred' : 'fallback'}</span>
                  <button type="button" className="btn small" disabled={k === 0} aria-label="Move reviewer up" onClick={() => patch(i, (x) => { const a = [...x.reviewers]; [a[k - 1], a[k]] = [a[k]!, a[k - 1]!]; return { ...x, reviewers: a }; })}>↑</button>
                  <button type="button" className="btn small" disabled={k === r.reviewers.length - 1} aria-label="Move reviewer down" onClick={() => patch(i, (x) => { const a = [...x.reviewers]; [a[k + 1], a[k]] = [a[k]!, a[k + 1]!]; return { ...x, reviewers: a }; })}>↓</button>
                  <button type="button" className="btn small" aria-label="Remove reviewer" onClick={() => patch(i, (x) => ({ ...x, reviewers: x.reviewers.filter((_, n) => n !== k) }))}>Remove</button>
                </div>
              </li>
            ))}
          </ol>
          <div className="row"><button type="button" className="btn small" onClick={() => patch(i, (x) => ({ ...x, reviewers: [...x.reviewers, s.models[0] ? entryKey(s.models[0]) : ''] }))}>Add reviewer</button></div>
        </div>
      ))}
      <div className="row"><button type="button" className="btn" onClick={() => set((d) => ({ ...d, reviewRules: [...d.reviewRules, { implementer: 'any', reviewers: [] }] }))}>Add rule</button></div>
      <h3>Fallback reviewer</h3>
      <p className="hint">Used only when no listed model is independent of everyone who worked on the change (for example Anthropic and OpenAI both implemented it), or when the implementer's model is unknown. It never reviews work done by its own model. The launch record says the fallback was used.</p>
      <label className="row">Fallback reviewer{' '}
        <select value={s.fallbackReviewer} aria-label="Fallback reviewer" onChange={(e) => set((d) => ({ ...d, fallbackReviewer: e.target.value }))}>
          <option value="">None (refuse the review)</option>
          {s.fallbackReviewer && !s.models.some((m) => entryKey(m) === s.fallbackReviewer) && <option value={s.fallbackReviewer}>{s.fallbackReviewer} (not listed)</option>}
          {s.models.filter((m) => rolesOf(s, m).includes('review')).map((m) => <option key={entryKey(m)} value={entryKey(m)}>{label(entryKey(m))}</option>)}
        </select>
      </label>
    </section>
  );
}

const isoMin = (ms: number | null) => (ms === null ? '' : new Date(ms).toISOString().slice(0, 16).replace('T', ' '));
const parseUtc = (v: string): number | null => { const n = Date.parse(`${v.trim().replace(' ', 'T')}${/Z|[+-]\d\d:?\d\d$/.test(v.trim()) ? '' : 'Z'}`); return v.trim() && Number.isFinite(n) ? n : null; };

/** Time typed as UTC; kept as text while typing and applied on blur. */
function UtcField({ value, label, onCommit }: { value: number | null; label: string; onCommit: (ms: number | null) => void }) {
  const [text, setText] = useState(isoMin(value));
  useEffect(() => setText(isoMin(value)), [value]);
  return <input type="text" value={text} placeholder="YYYY-MM-DD HH:MM" aria-label={label} style={{ width: 170 }} onChange={(e) => setText(e.target.value)}
    onBlur={() => { const n = parseUtc(text); if (n !== null || !text.trim()) onCommit(n); else setText(isoMin(value)); }} />;
}

function ClaudeReadingCard({ s, set }: { s: Draft; set: (f: (d: Draft) => Draft) => void }) {
  const r = s.claudeReading;
  const put = (patch: Partial<NonNullable<Settings['claudeReading']>>) => set((d) => ({ ...d, claudeReading: { percent: 0, at: Date.now(), resetsAt: null, ...(d.claudeReading ?? {}), ...patch } }));
  return (
    <section className="card" aria-labelledby="orca-claude-reading">
      <h3 id="orca-claude-reading">Claude subscription reading</h3>
      <p className="hint">Claude gives no usage figure the plugin can read, so type the last one you saw (times in UTC). The Orca bridge page shows it with its age and the Sonnet launches since. Clear it to hide the line.</p>
      <div className="row">
        <label className="row">Used <input type="number" min={0} max={100} step={1} value={r?.percent ?? ''} aria-label="Claude subscription used, percent" style={{ width: 70 }}
          onChange={(e) => { const n = Number(e.target.value); if (e.target.value === '') set((d) => ({ ...d, claudeReading: null })); else if (Number.isFinite(n)) put({ percent: Math.min(100, Math.max(0, n)) }); }} /> %</label>
        <label className="row">read at <UtcField value={r?.at ?? null} label="Claude reading taken at (UTC)" onCommit={(ms) => { if (ms !== null) put({ at: ms }); }} /></label>
        <button type="button" className="btn small" onClick={() => put({ at: Date.now() })}>Now</button>
        <label className="row">resets at <UtcField value={r?.resetsAt ?? null} label="Claude window resets at (UTC)" onCommit={(ms) => put({ resetsAt: ms })} /></label>
        <button type="button" className="btn small" disabled={!r} onClick={() => set((d) => ({ ...d, claudeReading: null }))}>Clear</button>
      </div>
    </section>
  );
}

function CleanupCard({ s, set }: { s: Draft; set: (f: (d: Draft) => Draft) => void }) {
  return (
    <section className="card" aria-labelledby="orca-clean">
      <h3 id="orca-clean">Cleanup</h3>
      <label className="row"><input type="checkbox" checked={s.autoCloseSessions} onChange={(e) => set((d) => ({ ...d, autoCloseSessions: e.target.checked }))} /> Close finished worker sessions automatically</label>
      <label className="row">Close an uncollected finished session after
        <input type="number" min={1} value={s.closeAfterHours} aria-label="Hours before closing" onChange={(e) => set((d) => ({ ...d, closeAfterHours: Math.max(1, Math.floor(Number(e.target.value)) || 1) }))} /> hours</label>
      <label className="row"><input type="checkbox" checked={s.autoRemoveMergedWorktrees} onChange={(e) => set((d) => ({ ...d, autoRemoveMergedWorktrees: e.target.checked }))} /> Remove clean worktrees: branch merged into main, or task done or cancelled for 6+ hours (local branch kept)</label>
      <h3>Finished sessions the plugin did not launch</h3>
      <p className="hint">Closes Orca terminal sessions that are done and idle, whose worktree is clean and under a workspace folder, with no other live session in it and no plugin watch or worker. Role bots and kept patterns are never closed. Worktrees are not removed by this.</p>
      <label className="row"><input type="checkbox" checked={s.autoCloseUntrackedSessions} onChange={(e) => set((d) => ({ ...d, autoCloseUntrackedSessions: e.target.checked }))} /> Close them automatically</label>
      <label className="row">Only after they have been done for
        <input type="number" min={1} value={s.untrackedCloseAfterHours} aria-label="Hours before closing untracked sessions" onChange={(e) => set((d) => ({ ...d, untrackedCloseAfterHours: Math.max(1, Math.floor(Number(e.target.value)) || 1) }))} /> hours, at most
        <input type="number" min={1} value={s.untrackedCloseBatch} aria-label="Most closed per minute" onChange={(e) => set((d) => ({ ...d, untrackedCloseBatch: Math.max(1, Math.floor(Number(e.target.value)) || 1) }))} /> per minute</label>
      <label className="row">Workspace folders <input type="text" style={{ minWidth: 320 }} defaultValue={s.workspaceRoots.join(', ')} aria-label="Workspace folders, comma separated"
        onBlur={(e) => { const v = e.target.value.split(',').map((x) => x.trim()).filter(Boolean); set((d) => ({ ...d, workspaceRoots: v.length ? v : d.workspaceRoots })); }} /></label>
      <label className="row">Never close sessions matching <input type="text" style={{ minWidth: 320 }} defaultValue={s.keepSessionPatterns.join(', ')} aria-label="Keep patterns, comma separated"
        onBlur={(e) => { const v = e.target.value.split(',').map((x) => x.trim()).filter(Boolean); set((d) => ({ ...d, keepSessionPatterns: v })); }} /></label>
    </section>
  );
}

export function OrcaSettings({ context }: PluginPageProps) {
  const companyId = context.companyId ?? '';
  const catalogQuery = usePluginData<Catalog>("catalog", { companyId });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saved, setSaved] = useState<string>('');
  const [status, setStatus] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);
  const [tab, setTab] = useState<SettingsTab>('models');
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!companyId) return;
    let live = true;
    loadSettings(companyId).then((s) => { if (live) { setDraft(s); setSaved(JSON.stringify(s)); } }).catch((e) => { if (live) setLoadError(String(e.message ?? e)); });
    return () => { live = false; };
  }, [companyId]);

  const errors = useMemo(() => (draft ? validateSettings(draft).concat(draft.models.some((m) => !m.model) ? ['A model row has no model chosen.'] : []) : []), [draft]);
  const dirty = !!draft && JSON.stringify(draft) !== saved;
  const set = (f: (d: Draft) => Draft) => { setStatus(null); setDraft((d) => (d ? f(d) : d)); };

  if (!companyId) return <section className="orca"><style>{css}</style><p>Open a company, then Settings, Orca bridge.</p></section>;
  if (loadError) return <section className="orca"><style>{css}</style><div className="banner error" role="alert">Could not load the settings: {loadError}</div></section>;
  if (!draft) return <section className="orca"><style>{css}</style><p role="status">Loading…</p></section>;

  return (
    <section className="orca" aria-label="Orca bridge settings">
      <style>{css}</style>
      <div className="row spread"><h2>Orca bridge</h2>
        <div className="row">
          <button type="button" className="btn" disabled={!dirty} onClick={() => { setDraft(JSON.parse(saved) as Draft); setStatus(null); }}>Discard changes</button>
          <button type="button" className="btn" onClick={() => set(() => ({ ...DEFAULTS, ...pickKeep(draft) }))}>Reset to defaults</button>
          <button type="button" className="btn primary" disabled={!dirty || errors.length > 0} onClick={() => {
            setStatus({ tone: 'info', text: 'Saving…' });
            saveSettings(companyId, draft).then(() => { setSaved(JSON.stringify(draft)); setStatus({ tone: 'ok', text: 'Saved. New launches use these rules right away.' }); })
              .catch((e) => setStatus({ tone: 'error', text: `Not saved: ${String(e.message ?? e)}` }));
          }}>Save</button>
        </div>
      </div>
      <p className="muted">Which models may do which work, how many may run at once, and who may review whom. The same model or provider never reviews its own work.</p>
      {status && <div className={`banner ${status.tone}`} role="status">{status.text}</div>}
      {errors.length > 0 && <div className="banner error" role="alert"><strong>Fix these before saving</strong><ul style={{ margin: 0, paddingLeft: 18 }}>{errors.map((e, i) => <li key={i}>{e}</li>)}</ul></div>}
      {catalogQuery.data?.notes?.length ? <div className="banner info">{catalogQuery.data.notes.map((n, i) => <p key={i}>{n}</p>)}</div> : null}
      <div className="orca-tabs" role="tablist" aria-label="Orca bridge settings sections">
        {SETTINGS_TABS.map((t) => (
          <button key={t.id} type="button" role="tab" id={`orca-set-tab-${t.id}`} aria-selected={tab === t.id} aria-controls="orca-set-panel" tabIndex={tab === t.id ? 0 : -1}
            className={`orca-tab${tab === t.id ? ' on' : ''}`} onClick={() => setTab(t.id)}
            onKeyDown={(e) => { const i = SETTINGS_TABS.findIndex((x) => x.id === tab); const n = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (n) { e.preventDefault(); const next = SETTINGS_TABS[(i + n + SETTINGS_TABS.length) % SETTINGS_TABS.length]!.id; setTab(next); document.getElementById(`orca-set-tab-${next}`)?.focus(); } }}>
            {t.label}
          </button>))}
      </div>
      <div role="tabpanel" id="orca-set-panel" aria-labelledby={`orca-set-tab-${tab}`} style={{ display: 'grid', gap: 16 }}>
      {tab === 'models' && <LanesCard s={draft} catalog={catalogQuery.data ?? undefined} set={set} />}
      {tab === 'lanes' && <RoleLanesCards s={draft} set={set} say={(text) => setStatus({ tone: 'info', text })} />}
      {tab === 'review' && <RulesCard s={draft} set={set} />}
      {tab === 'claude' && <ClaudeReadingCard s={draft} set={set} />}
      {tab === 'cleanup' && <CleanupCard s={draft} set={set} />}
      </div>
    </section>
  );
}

type SettingsTab = 'models' | 'lanes' | 'review' | 'claude' | 'cleanup';
const SETTINGS_TABS: { id: SettingsTab; label: string }[] = [
  { id: 'models', label: 'Models and roles' }, { id: 'lanes', label: 'Lanes per role' }, { id: 'review', label: 'Who reviews what' },
  { id: 'claude', label: 'Claude reading' }, { id: 'cleanup', label: 'Cleanup' },
];

/** Reset keeps the settings that are not on this page. */
function pickKeep(d: Settings): Partial<Settings> {
  return { orcaCliPath: d.orcaCliPath, orcaHome: d.orcaHome, finishedAfterChecks: d.finishedAfterChecks, expiryHours: d.expiryHours, cliFailureAlertAfter: d.cliFailureAlertAfter, mainBranches: d.mainBranches, opencodeConfigPath: d.opencodeConfigPath, codexConfigPath: d.codexConfigPath, limitsFilePath: d.limitsFilePath, claudeReading: d.claudeReading };
}

/** The instance page: the rules live in each company's settings. */
export function OrcaInstanceSettings({ context }: PluginSettingsPageProps) {
  const nav = useHostNavigation();
  return (
    <section className="orca" aria-label="Orca bridge">
      <style>{css}</style>
      <h2>Orca bridge</h2>
      <p>Workers, caps, roles and review rules are set per company.</p>
      {context.companyId
        ? <div className="row"><a className="btn primary" style={{ textDecoration: 'none' }} {...nav.linkProps('/company/settings/orca')}>Open the settings for this company</a></div>
        : <p>Open a company, then Settings, Orca bridge.</p>}
    </section>
  );
}
