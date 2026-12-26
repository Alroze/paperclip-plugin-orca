// Instance settings with defaults. Anything missing or out of range falls back to the default.
export interface Settings {
  orcaCliPath: string;
  orcaHome: string;
  finishedAfterChecks: number;
  expiryHours: number;
  cliFailureAlertAfter: number;
}

export const DEFAULTS: Settings = {
  orcaCliPath: '/home/paperclip/.local/bin/orca-ide',
  orcaHome: '/home/paperclip',
  finishedAfterChecks: 2,
  expiryHours: 24,
  cliFailureAlertAfter: 5,
};

const int = (v: unknown, d: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : d;
const text = (v: unknown, d: string): string => (typeof v === 'string' && v.trim() ? v.trim() : d);

export function parseSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    orcaCliPath: text(r.orcaCliPath, DEFAULTS.orcaCliPath),
    orcaHome: text(r.orcaHome, DEFAULTS.orcaHome),
    finishedAfterChecks: int(r.finishedAfterChecks, DEFAULTS.finishedAfterChecks, 1, 20),
    expiryHours: int(r.expiryHours, DEFAULTS.expiryHours, 1, 720),
    cliFailureAlertAfter: int(r.cliFailureAlertAfter, DEFAULTS.cliFailureAlertAfter, 1, 1000),
  };
}
