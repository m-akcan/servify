/**
 * Docker at startup. At boot Docker often comes up minutes after Servify (it restarts every container first), and a
 * user-level service can't be ordered after the system's docker.service. Exiting then made the service manager
 * restart Servify in a loop until Docker answered. Instead, a supervised Servify waits for Docker, with backoff, and
 * says so once. Run by hand, it gives up at once so the hint ("start Docker") shows straight away.
 */

export type WaitForDockerOptions<T> = {
  /** Reaches Docker (docker.init); throws while it isn't reachable. */
  init: () => Promise<T>;
  /** How long to keep trying before giving up; 0 tries once. */
  limitMs: number;
  /** Called once, when the first attempt fails and waiting begins. */
  onWaiting?: (error: Error) => void;
  /** Called when Docker answers after a wait. */
  onReady?: (waitedMs: number) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Delay before the second attempt; doubles up to maxDelayMs. */
  firstDelayMs?: number;
  maxDelayMs?: number;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolves with init()'s result as soon as Docker answers; rejects with the last error once limitMs has passed. */
export async function waitForDocker<T>(o: WaitForDockerOptions<T>): Promise<T> {
  const sleep = o.sleep ?? defaultSleep;
  const now = o.now ?? Date.now;
  const maxDelay = o.maxDelayMs ?? 10_000;
  const started = now();
  let delay = o.firstDelayMs ?? 1000;
  let waiting = false;
  for (;;) {
    try {
      const v = await o.init();
      if (waiting) o.onReady?.(now() - started);
      return v;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      const left = o.limitMs - (now() - started);
      if (left <= 0) throw err;
      if (!waiting) {
        waiting = true;
        o.onWaiting?.(err);
      }
      await sleep(Math.min(delay, left));
      delay = Math.min(delay * 2, maxDelay);
    }
  }
}

/** How long to wait: SERVIFY_DOCKER_WAIT_SECONDS, else 30 min when run as a service and not at all by hand. */
export function dockerWaitLimitMs(env: NodeJS.ProcessEnv = process.env): number {
  const s = Number(env.SERVIFY_DOCKER_WAIT_SECONDS);
  if (env.SERVIFY_DOCKER_WAIT_SECONDS !== undefined && env.SERVIFY_DOCKER_WAIT_SECONDS !== '' && Number.isFinite(s) && s >= 0) return s * 1000;
  return env.SERVIFY_SUPERVISED === '1' ? 30 * 60_000 : 0;
}
