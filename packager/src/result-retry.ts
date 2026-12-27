export const resultRetryDelays = [1000, 2000, 5000, 10000, 20000, 30000];
export const resultTimeout = 15000;

export function isTerminal(status: string): boolean {
  return ['deployed', 'failed', 'duplicate_skipped', 'cancelled'].includes(status);
}

export function isTransient(status: number): boolean {
  return !status || status >= 500 || [408, 425, 429].includes(status);
}
