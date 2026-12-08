/**
 * Which alerts this phone has already shown, per server: the newest alert id seen on the Alerts screen. Newer ones
 * are unread (a dot on their row, a count on the bell). Kept on the device only.
 */
const KEY = (serverId: string) => `servify.alerts.seen.${serverId}`;
const EVENT = 'servify-alerts-seen';

export function seenId(serverId: string): number | null {
  try {
    const v = localStorage.getItem(KEY(serverId));
    return v === null ? null : Number(v) || 0;
  } catch {
    return null;
  }
}

export function markSeen(serverId: string, id: number) {
  try {
    if ((seenId(serverId) ?? -1) >= id) return;
    localStorage.setItem(KEY(serverId), String(id));
    window.dispatchEvent(new CustomEvent(EVENT, { detail: serverId }));
  } catch {}
}

/** Call `fn` when the seen mark of any server moves (the Alerts screen was opened). */
export function onSeen(fn: (serverId: string) => void): () => void {
  const h = (e: Event) => fn((e as CustomEvent<string>).detail);
  window.addEventListener(EVENT, h);
  return () => window.removeEventListener(EVENT, h);
}
