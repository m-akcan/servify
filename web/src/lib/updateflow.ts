import { api } from './api.ts';

export type Release = { version: string; tag: string; url: string; notes: string; publishedAt: string | null; signed?: boolean; signedBy?: string | null; unsigned?: boolean };
export type UpdateStatus = {
  version: string;
  installDir: string;
  cannotUpdate: string | null;
  lastCheck: { at: number; release: Release | null; blocked?: string | null; error?: string } | null;
  autoCheck?: boolean;
  autoCheckForced?: boolean;
  available?: { version: string; url: string; notes: string; publishedAt: string | null } | null;
  lastUpdate: { from: string; to: string; state: 'switched' | 'confirmed' | 'rolled-back' | 'failed'; error: string | null; finishedAt: number | null; previousKeptAt: string | null } | null;
};

export type UpdateOutcome = { ok: true } | { ok: false; error: string } | { ok: null };

/**
 * Install a release and wait for Servify to come back: `ok: true` when the new version answers (the caller reloads),
 * `ok: false` when it rolled back or failed, `ok: null` when it is still restarting after 8 minutes.
 */
export async function installAndWait(version: string, onRestarting?: () => void): Promise<UpdateOutcome> {
  await api.post('/system/update', { version });
  onRestarting?.();
  const until = Date.now() + 8 * 60_000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    const h = await fetch('/api/health').then((r) => (r.ok ? r.json() : null), () => null);
    if (!h) continue;
    const s = await api.get<UpdateStatus>('/system/update').catch(() => null);
    if (s?.lastUpdate?.state === 'confirmed' && h.version === version) return { ok: true };
    if (s?.lastUpdate && (s.lastUpdate.state === 'rolled-back' || s.lastUpdate.state === 'failed')) return { ok: false, error: s.lastUpdate.error ?? 'it went back to the previous version' };
  }
  return { ok: null };
}
