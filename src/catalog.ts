// The model catalog the settings page offers in its dropdowns. Files are only read, never written.
//   OpenCode: <orcaHome>/.config/opencode/opencode.json  providers.<name>.models.<id>  -> `<name>/<id>` (also reads a `provider` key)
//   Codex:    <orcaHome>/.orca/codex/config.toml          every `model = "..."` and `review_model = "..."` line
//   Claude:   built-in list; the settings page can add more by hand
// A model already in the settings always appears too, so a saved choice never disappears from its dropdown.
import { readFile } from 'node:fs/promises';
import { guessProvider, PROVIDER_NAMES, type Settings } from './config.ts';

export interface CatalogModel { agent: string; model: string; provider: string; label: string; source: string }
export interface Catalog {
  providers: { id: string; name: string }[];
  models: CatalogModel[];
  /** Problems reading the files; the catalog still holds whatever else was found. */
  notes: string[];
}
export type ReadText = (path: string) => Promise<string>;

export const CLAUDE_MODELS = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'];

const realRead: ReadText = (p) => readFile(p, 'utf8');

export function parseOpencode(json: string): { id: string; label: string }[] {
  const j = JSON.parse(json) as Record<string, unknown>;
  const out: { id: string; label: string }[] = [];
  for (const key of ['providers', 'provider']) {
    const group = j[key];
    if (!group || typeof group !== 'object') continue;
    for (const [prov, def] of Object.entries(group as Record<string, unknown>)) {
      const models = (def as { models?: unknown } | null)?.models;
      if (!models || typeof models !== 'object') continue;
      for (const [id, m] of Object.entries(models as Record<string, unknown>)) {
        const name = (m as { name?: unknown } | null)?.name;
        out.push({ id: `${prov}/${id}`, label: typeof name === 'string' && name ? name : id });
      }
    }
  }
  return out;
}

export function parseCodexToml(toml: string): string[] {
  const found = new Set<string>();
  for (const m of toml.matchAll(/^\s*(?:review_)?model\s*=\s*"([^"]+)"/gm)) found.add(m[1]!);
  return [...found];
}

export async function loadCatalog(s: Settings, read: ReadText = realRead): Promise<Catalog> {
  const notes: string[] = [];
  const models = new Map<string, CatalogModel>();
  const add = (agent: string, model: string, label: string, source: string, provider?: string) => {
    const k = `${agent}:${model}`;
    if (!models.has(k)) models.set(k, { agent, model, provider: provider ?? guessProvider(agent, model), label, source });
  };
  for (const m of CLAUDE_MODELS) add('claude', m, m, 'built-in');

  const ocPath = s.opencodeConfigPath || `${s.orcaHome}/.config/opencode/opencode.json`;
  try {
    for (const m of parseOpencode(await read(ocPath))) {
      // A model's name often says who makes it ("GLM-5.3"), which the id alone may not.
      add('opencode', m.id, m.label, 'opencode.json', guessProvider('opencode', `${m.id} ${m.label}`));
    }
  } catch (e) { notes.push(`Could not read ${ocPath}: ${String(e instanceof Error ? e.message : e).slice(0, 120)}`); }

  const cxPath = s.codexConfigPath || `${s.orcaHome}/.orca/codex/config.toml`;
  try {
    for (const m of parseCodexToml(await read(cxPath))) add('codex', m, m, 'codex config.toml');
  } catch (e) { notes.push(`Could not read ${cxPath}: ${String(e instanceof Error ? e.message : e).slice(0, 120)}`); }

  for (const m of s.models) add(m.agent, m.model, m.model, 'settings', m.provider);

  const ids = new Set<string>([...Object.keys(PROVIDER_NAMES), ...s.providers.map((p) => p.id), ...[...models.values()].map((m) => m.provider)]);
  const providers = [...ids].map((id) => ({ id, name: s.providers.find((p) => p.id === id)?.name ?? PROVIDER_NAMES[id] ?? id }));
  return { providers, models: [...models.values()], notes };
}
