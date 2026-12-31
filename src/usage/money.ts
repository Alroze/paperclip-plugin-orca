// Money as BigInt units (10^7 per cent), the scale of the numeric(24,7) column. No floats.
const SCALE = 10_000_000n;
export function centsToUnits(v: string): bigint {
  const [whole, frac = ''] = v.split('.');
  return BigInt(whole || '0') * SCALE + BigInt(frac.padEnd(7, '0').slice(0, 7) || '0');
}
export const unitsToCents = (u: bigint): string => `${u / SCALE}.${String(u % SCALE).padStart(7, '0')}`;
