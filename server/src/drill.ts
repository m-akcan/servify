/**
 * Recovery drills: a copy of a Servify brought back from its own backup (`servify recover … --drill`) to check that the
 * backup really brings everything back — while the real Servify keeps running. A drill copy holds the same settings,
 * credentials and backup records, so everything that reaches outside is off:
 *
 *   - off-site backup destinations are read-only (s3.ts refuses every request but GET and HEAD): no backups there, no
 *     retention, no deleting, no clean-up of interrupted uploads — the real Servify's backups stay exactly as they are;
 *     a restore's safety backup goes to this machine instead;
 *   - no scheduled backups, no Servify self-backup, no scheduled jobs (cron);
 *   - no automatic DNS, no certificate orders (Let's Encrypt would count the failed checks against the real domains);
 *   - no notifications or phone pushes, no commit statuses, no git polling, no update checks, no uptime checks;
 *   - a banner in the dashboard says so.
 *
 * Services are brought back by hand (Settings → Servify backup → Recovery), on this machine, as in a real recovery.
 * If the real machine is gone for good meanwhile, "End the drill" (owner) turns the copy into the real Servify: the
 * flag goes, and everything above starts again with the next start of Servify.
 */
import { kv } from './db.ts';
import { recordActivity, type Actor } from './events.ts';
import { HttpError } from './util.ts';

export type DrillInfo = { since: number; from: { host: string | null; version: string | null; created: number | null; instance?: string | null } };

let cache: DrillInfo | null | undefined;

/** The drill this copy is in, or null for a real Servify. */
export function drill(): DrillInfo | null {
  if (cache === undefined) {
    try {
      cache = JSON.parse(kv.get('drill') ?? 'null') as DrillInfo | null;
    } catch {
      cache = null;
    }
  }
  return cache;
}
export const inDrill = () => drill() !== null;

/** Refuse something a drill copy must not do (it would act on the real Servify's destinations, domains or people). */
export function refuseInDrill(what: string) {
  if (inDrill()) throw new HttpError(409, `this is a recovery drill: ${what} is off, so the real Servify isn't touched (end the drill under Settings → Servify backup to make this the real one)`);
}

/** Log once at start which background work stays off. */
export function skipInDrill(what: string): boolean {
  if (!inDrill()) return false;
  console.log(`  [drill] ${what}: off (recovery drill)`);
  return true;
}

/** "End the drill": this copy becomes the real Servify (after a restart everything starts again). */
export function endDrill(actor: Actor) {
  if (!inDrill()) throw new HttpError(409, 'this Servify is not a recovery drill');
  kv.delete('drill');
  cache = null;
  recordActivity(actor, 'drill.ended', 'The recovery drill was ended: this copy is now the real Servify (restart it to start backups, DNS and the rest)', null, null);
  return { ok: true, restartNeeded: true };
}
