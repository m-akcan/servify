import { useEffect, useState } from 'react';
import type { ServiceView } from '../lib/types.ts';
import { api } from '../lib/api.ts';
import { bytes } from '../lib/volumes.tsx';
import { Button, Modal, Field, Switch, Segmented, toast, toastError, confirmDialog } from '../components/ui.tsx';
import { Icon } from '../components/Icon.tsx';

/** A config file as the API lists it (no content). */
export type ServiceFile = { path: string; size: number; sha256: string; mode: string; uid: number | null; gid: number | null; readOnly: boolean; text: boolean; updatedAt: number };
type FileContent = ServiceFile & { encoding: 'utf8' | 'base64' | null; content: string | null; masked?: boolean };

const MAX = 1024 * 1024;
const q = (path: string) => `?path=${encodeURIComponent(path)}`;

function toBase64(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Config files: placed into every container of the service at an absolute path before it starts. */
export function ServiceFiles({ service: s }: { service: ServiceView }) {
  const [files, setFiles] = useState<ServiceFile[] | null>(null);
  const [dialog, setDialog] = useState<{ edit: ServiceFile | null } | null>(null);
  const pendingKey = (s.pendingChanges ?? []).join(',');
  const load = () =>
    api
      .get<ServiceFile[]>(`/services/${s.id}/files`)
      .then(setFiles)
      .catch(() => setFiles([]));
  useEffect(() => {
    void load();
  }, [s.id, pendingKey]);

  const remove = async (f: ServiceFile) => {
    const ok = await confirmDialog({ title: `Remove ${f.path}?`, body: `Servify stops placing it into ${s.name}'s containers. Running containers keep their copy until the next deploy or restart.`, confirm: 'Remove', danger: true });
    if (!ok) return;
    try {
      await api.del(`/services/${s.id}/files${q(f.path)}`);
      toast({ title: `Removed ${f.path}`, body: 'Takes effect on the next deploy or restart.', tone: 'ok' });
      void load();
    } catch (e) {
      toastError(e, 'Could not remove it');
    }
  };

  return (
    <>
      {files?.map((f) => (
        <div key={f.path} className="setting-row volume-row">
          <Icon name={f.readOnly ? 'lock' : f.text ? 'edit' : 'box'} size={14} />
          <span className="mono grow truncate" title={f.path}>
            {f.path}
          </span>
          <span className="faint mono" style={{ fontSize: 11 }}>
            {bytes(f.size)}
          </span>
          <span className="badge" data-tone="idle">
            {f.mode}
            {f.uid !== null || f.gid !== null ? ` · ${f.uid ?? 0}:${f.gid ?? 0}` : ''}
            {f.readOnly ? ' · read-only' : ''}
            {f.text ? '' : ' · binary'}
          </span>
          <Button size="sm" variant="ghost" icon="edit" onClick={() => setDialog({ edit: f })}>
            Edit
          </Button>
          <a className="btn btn-ghost btn-sm" href={`/api/services/${s.id}/files/download${q(f.path)}`} download title="Download">
            <Icon name="download" size={14} />
          </a>
          <Button size="sm" variant="ghost" icon="trash" iconOnly aria-label={`Remove ${f.path}`} onClick={() => void remove(f)} />
        </div>
      ))}
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <Button icon="plus" onClick={() => setDialog({ edit: null })}>
          Add file
        </Button>
        <span className="faint" style={{ fontSize: 12 }}>
          {files?.length ? 'Changes take effect on the next deploy or restart (cron jobs: the next run).' : 'e.g. an nginx.conf or a settings file, up to 1 MB each.'}
        </span>
      </div>
      {dialog && (
        <FileDialog
          service={s}
          edit={dialog.edit}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            void load();
          }}
        />
      )}
    </>
  );
}

function FileDialog({ service: s, edit, onClose, onSaved }: { service: ServiceView; edit: ServiceFile | null; onClose: () => void; onSaved: () => void }) {
  const [path, setPath] = useState(edit?.path ?? '/etc/');
  const [source, setSource] = useState<'text' | 'upload'>(edit && !edit.text ? 'upload' : 'text');
  const [text, setText] = useState('');
  const [upload, setUpload] = useState<{ name: string; size: number; base64: string } | null>(null);
  const [mode, setMode] = useState(edit?.mode ?? '0644');
  const [uid, setUid] = useState(edit?.uid != null ? String(edit.uid) : '');
  const [gid, setGid] = useState(edit?.gid != null ? String(edit.gid) : '');
  const [readOnly, setReadOnly] = useState(edit?.readOnly ?? false);
  const [loaded, setLoaded] = useState(!edit || !edit.text);
  const [masked, setMasked] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!edit?.text) return;
    api
      .get<FileContent>(`/services/${s.id}/files/content${q(edit.path)}`)
      .then((f) => {
        if (f.masked) setMasked(true);
        else setText(f.content ?? '');
        setLoaded(true);
      })
      .catch((e) => {
        toastError(e, 'Could not load the file');
        onClose();
      });
  }, [edit?.path]);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX) {
      toast({ title: `${file.name} is ${bytes(file.size)}`, body: 'A config file can be at most 1 MB. Put bigger files in a volume.', tone: 'err' });
      return;
    }
    setUpload({ name: file.name, size: file.size, base64: toBase64(await file.arrayBuffer()) });
    if (!edit && (path === '/etc/' || path.endsWith('/'))) setPath(`${path}${file.name}`);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body: Record<string, unknown> = { path: path.trim(), mode: mode.trim(), uid: uid.trim() === '' ? null : Number(uid), gid: gid.trim() === '' ? null : Number(gid), readOnly };
      if (edit && edit.path !== path.trim()) body.renameFrom = edit.path;
      if (source === 'upload' && upload) Object.assign(body, { content: upload.base64, encoding: 'base64' });
      else if (source === 'text' && !masked && (!edit || edit.text)) body.content = text;
      await api.put(`/services/${s.id}/files`, body);
      toast({ title: `Saved ${path.trim()}`, body: s.activeDeploymentId ? 'Deploy or restart to put it into the running containers.' : undefined, tone: 'ok' });
      onSaved();
    } catch (err) {
      toastError(err, 'Could not save the file');
    } finally {
      setBusy(false);
    }
  };

  const tooBig = source === 'text' && new Blob([text]).size > MAX;
  const ready = path.trim().startsWith('/') && !path.trim().endsWith('/') && loaded && !tooBig && (source === 'text' ? true : !!upload || !!edit);
  return (
    <Modal open onClose={onClose} width={640}>
      <form onSubmit={submit} className="modal-body col" style={{ gap: 14 }}>
        <div>
          <h2 className="h2">{edit ? `Edit ${edit.path}` : 'Add a config file'}</h2>
          <p className="muted" style={{ margin: '4px 0 0' }}>
            Servify keeps the file (encrypted) and puts it into every container of {s.name} at this path before it starts — replicas, cron job runs and pre-deploy commands. A file the image already has there is replaced. Changes take effect on the next deploy or restart; what the app writes to it inside the container doesn’t last.
          </p>
        </div>
        <Field label="Path in the container">
          <input className="input mono" autoFocus={!edit} placeholder="/etc/nginx/nginx.conf" value={path} onChange={(e) => setPath(e.target.value)} spellCheck={false} />
        </Field>
        <Segmented
          value={source}
          onChange={setSource}
          options={[
            { value: 'text', label: edit && !edit.text ? 'Binary file' : 'Text' },
            { value: 'upload', label: edit ? 'Replace with a file' : 'Upload a file' },
          ]}
        />
        {source === 'text' && edit && !edit.text ? (
          <div className="faint" style={{ fontSize: 12 }}>
            A binary file ({bytes(edit.size)}) — download it to look inside, or replace it with an upload.
          </div>
        ) : source === 'text' ? (
          masked ? (
            <div className="faint" style={{ fontSize: 12 }}>
              The content is hidden for this sign-in. You can still change the mode, owner and read-only setting.
            </div>
          ) : (
            <textarea className="textarea mono" style={{ minHeight: 240, fontSize: 12 }} value={text} disabled={!loaded} placeholder={loaded ? 'Paste or type the file here' : 'Loading…'} spellCheck={false} onChange={(e) => setText(e.target.value)} />
          )
        ) : (
          <label className="vol-choice" style={{ cursor: 'pointer' }}>
            <Icon name="upload" size={14} />
            <span className="grow truncate">{upload ? `${upload.name} · ${bytes(upload.size)}` : edit ? 'Pick a file to replace the stored one' : 'Pick a file (up to 1 MB)'}</span>
            <input type="file" style={{ display: 'none' }} onChange={(e) => void pick(e.target.files?.[0])} />
          </label>
        )}
        {tooBig && <div style={{ color: 'var(--err)', fontSize: 12 }}>That is over 1 MB — put bigger files in a volume.</div>}
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <Field label="Mode" hint="Octal, e.g. 0644 or 0600.">
            <input className="input mono" style={{ width: 90 }} value={mode} onChange={(e) => setMode(e.target.value)} />
          </Field>
          <Field label="Owner uid" hint="Empty = root.">
            <input className="input mono" style={{ width: 90 }} inputMode="numeric" value={uid} onChange={(e) => setUid(e.target.value)} />
          </Field>
          <Field label="Group gid" hint="Empty = root.">
            <input className="input mono" style={{ width: 90 }} inputMode="numeric" value={gid} onChange={(e) => setGid(e.target.value)} />
          </Field>
        </div>
        <label className="setting-row" style={{ cursor: 'pointer' }}>
          <div className="grow">
            <div className="title">Read-only</div>
            <div className="desc">Placed without write permission. A program running as root inside the container could still change its copy until the next deploy.</div>
          </div>
          <Switch checked={readOnly} onChange={setReadOnly} />
        </label>
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" icon="check" loading={busy} disabled={!ready}>
            Save file
          </Button>
        </div>
      </form>
    </Modal>
  );
}
