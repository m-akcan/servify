/**
 * When several sites stop answering at the same moment, the likely cause is what they share: this machine's internet
 * connection, its router or its DNS. This decides that and words the alerts, with no imports, so tests can load it
 * without opening a database. uptime.ts keeps the state and sends.
 */

/** How many different hosts have to fail together. */
export const GROUP_MIN_HOSTS = 3;
/** How far apart their first failures may be: checks run once a minute, spread over it. */
export const GROUP_WINDOW_MS = 2 * 60_000;

/** A check that is failing without an answer from its target (timeout, DNS, no route). */
export type Failing = { host: string; name: string; since: number };

/** Those that started failing at about the same time as `at`. */
export const failingTogether = (at: number, failing: Failing[]) => failing.filter((f) => Math.abs(f.since - at) <= GROUP_WINDOW_MS);

export const isConnectionProblem = (together: Failing[]) => new Set(together.map((f) => f.host)).size >= GROUP_MIN_HOSTS;

/** "a, b, c and 2 more". */
export function nameList(names: string[], max = 5): string {
  const all = [...new Set(names)];
  if (all.length > max) return `${all.slice(0, max).join(', ')} and ${all.length - max} more`;
  return all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}` : all[0] ?? '';
}

/** The phone app pairs a problem with its all-clear by what comes before "is down" / "is back up": keep both. */
export const CONNECTION_DOWN_TITLE = "This server's internet connection is down or unstable";
export const CONNECTION_UP_TITLE = "This server's internet connection is back up";

export function connectionDownMessage(names: string[], error: string | null): string {
  return `${new Set(names).size} sites stopped answering at about the same time: ${nameList(names)}. The likely cause is this server's internet connection, its router or its DNS, not the sites themselves.${error ? ` The first error was: ${error}.` : ''} Servify will tell you when they can be reached again.`;
}

export function connectionUpMessage(names: string[], duration: string, still: string[]): string {
  return `${nameList(names)} can be reached again after ${duration}.${still.length ? ` Still not answering: ${nameList(still)}.` : ''}`;
}
