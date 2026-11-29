import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import { useStore } from '../lib/store.ts';
import { installAndWait, type UpdateStatus } from '../lib/updateflow.ts';
import { navigate } from '../lib/router.ts';
import { Button, toast } from './ui.tsx';
import { Icon } from './Icon.tsx';

const laterKey = (v: string) => `servify.update.later:${v}`;
const LATER_MS = 24 * 3600_000;

function laterActive(v: string): boolean {
  try {
    return Number(localStorage.getItem(laterKey(v)) ?? 0) > Date.now();
  } catch {
    return false;
  }
}

/** The first lines of the release notes, without Markdown marks: a taste of what's new. */
function teaser(notes: string): string[] {
  return notes
    .split('\n')
    .map((l) => l.replace(/^#+\s*/, '').replace(/\*\*|`/g, '').replace(/^[-*]\s+/, '• ').trim())
    .filter((l) => l && !/^updating$/i.test(l))
    .slice(0, 4);
}

/**
 * The owner's popup when Servify found a newer release in the background (every 6 hours on the server): what's new,
 * Later (asks again in a day, or for the next version) and Update now (the same flow as Settings → General → Updates).
 */
export function UpdatePrompt() {
  const system = useStore((s) => s.system);
  const owner = system?.actor.type === 'user';
  const [st, setSt] = useState<UpdateStatus | null>(null);
  const [hidden, setHidden] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'installing' | 'restarting'>('idle');

  useEffect(() => {
    if (!owner) return;
    const load = () => void api.get<UpdateStatus>('/system/update').then(setSt).catch(() => setSt(null));
    load();
    const t = setInterval(load, 15 * 60_000);
    const onFocus = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [owner]);

  const a = st?.available;
  if (!owner || !a || hidden || (phase === 'idle' && laterActive(a.version))) return null;

  const later = () => {
    try {
      localStorage.setItem(laterKey(a.version), String(Date.now() + LATER_MS));
    } catch {}
    setHidden(true);
  };
  const update = async () => {
    setPhase('installing');
    try {
      const r = await installAndWait(a.version, () => setPhase('restarting'));
      if (r.ok) {
        toast({ title: `Updated to ${a.version}`, tone: 'ok' });
        location.reload();
        return;
      }
      toast(r.ok === false ? { title: `The update to ${a.version} didn’t work`, body: r.error, tone: 'err' } : { title: 'Still restarting', body: 'Reload this page in a minute.', tone: 'idle' });
    } catch (e) {
      toast({ title: 'Could not update', body: (e as Error).message, tone: 'err' });
    }
    setPhase('idle');
  };

  const lines = teaser(a.notes);
  return (
    <div className="update-prompt rise-in" role="dialog" aria-label={`Servify ${a.version} is available`}>
      <div className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
        <div className="update-prompt-icon">
          <Icon name="arrowUp" size={16} />
        </div>
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="update-prompt-title">Servify {a.version} is available</div>
          <div className="faint" style={{ fontSize: 12 }}>
            You run {st!.version}
            {a.publishedAt ? ` · released ${new Date(a.publishedAt).toLocaleDateString()}` : ''}
          </div>
        </div>
        {phase === 'idle' && (
          <button className="icon-btn" aria-label="Later" onClick={later}>
            <Icon name="x" size={15} />
          </button>
        )}
      </div>
      {lines.length > 0 && (
        <ul className="update-prompt-notes">
          {lines.map((l, i) => (
            <li key={i} className="truncate">
              {l}
            </li>
          ))}
        </ul>
      )}
      {st!.cannotUpdate ? (
        <div className="faint" style={{ fontSize: 12, lineHeight: 1.5 }}>
          Can’t update from here: {st!.cannotUpdate}.
        </div>
      ) : phase !== 'idle' ? (
        <div className="faint" style={{ fontSize: 12.5 }}>
          {phase === 'installing' ? 'Downloading, checking and testing the release…' : 'Restarting on the new version — your services keep running…'}
        </div>
      ) : (
        <div className="faint" style={{ fontSize: 12, lineHeight: 1.5 }}>
          Takes a few seconds; the dashboard reloads by itself. If the new version can’t start, Servify goes back to {st!.version} on its own.
        </div>
      )}
      <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
        <a className="btn btn-ghost btn-sm" href={a.url} target="_blank" rel="noreferrer">
          What’s new
        </a>
        {phase === 'idle' && (
          <Button size="sm" variant="ghost" onClick={later}>
            Later
          </Button>
        )}
        {st!.cannotUpdate ? (
          <Button size="sm" onClick={() => navigate('/settings/general')}>
            Settings
          </Button>
        ) : (
          <Button size="sm" variant="primary" icon="arrowUp" loading={phase !== 'idle'} onClick={() => void update()}>
            {phase === 'idle' ? 'Update now' : 'Updating…'}
          </Button>
        )}
      </div>
    </div>
  );
}
