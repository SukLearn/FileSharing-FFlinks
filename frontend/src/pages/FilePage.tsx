import { useQueryClient } from '@tanstack/react-query';
import { Download, KeyRound, Lock, LogIn, Save, Trash2, UserPlus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { api, ApiError, errorMessage } from '../api/client';
import { qk, useConfig, useFile, useMe, useRefreshFiles } from '../api/hooks';
import type { FileItem, Retention, Visibility } from '../api/types';
import { CodeField } from '../components/CodeRetrieval';
import { AnonymousNote, ConfirmDialog, CopyField, useToast } from '../components/overlay';
import { SharesManager } from '../components/SharesManager';
import {
  Button,
  buttonClass,
  ErrorBox,
  FileIcon,
  KeyValue,
  LinkButton,
  Panel,
  Segmented,
  Spinner,
  StatusBadge,
  VisibilityBadge,
} from '../components/ui';
import { expiryLabel, fileLinkFor, formatBytes, formatDate, RETENTION_LABEL, RETENTION_SHORT } from '../lib/format';

function AccessCodeForm({ publicId }: { publicId: string }) {
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/files/${publicId}/unlock`, { method: 'POST', body: { code } });
      await qc.invalidateQueries({ queryKey: qk.file(publicId) });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-2">
      <label htmlFor="access-code" className="block text-[10px] uppercase tracking-[0.16em] text-dim">
        access code
      </label>
      <div className="flex flex-wrap gap-2">
        <CodeField id="access-code" value={code} onChange={setCode} />
        <Button type="submit" variant="primary" icon={KeyRound} busy={busy} disabled={code.length !== 6} className="h-11">
          unlock
        </Button>
      </div>
      {error ? <ErrorBox>{error}</ErrorBox> : null}
    </form>
  );
}

function LockedView({ publicId }: { publicId: string }) {
  const { data: me } = useMe();
  const location = useLocation();
  const redirect = encodeURIComponent(location.pathname);
  return (
    <div className="mx-auto max-w-xl space-y-4 pt-4">
      <Panel title="access restricted">
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <Lock className="mt-0.5 size-6 shrink-0 text-private" aria-hidden />
            <p className="text-sm text-dim">
              This file does not exist, has expired, or is private. Private files can only be opened by their owner, an
              administrator, or signed-in users who received access from the owner.
            </p>
          </div>
          <p className="text-xs text-dim">Received a six-character access code for this file? Enter it below.</p>
          <AccessCodeForm publicId={publicId} />
          {me?.user ? null : (
            <>
              <p className="text-xs text-dim">
                Codes and links from anonymous uploads work without an account. Files shared by registered users require
                signing in.
              </p>
              <AnonymousNote />
              <div className="flex flex-wrap gap-2">
                <Link to={`/login?redirect=${redirect}`} className={buttonClass('primary')}>
                  <LogIn className="size-3.5" aria-hidden /> sign in
                </Link>
                <Link to="/register" className={buttonClass('ghost')}>
                  <UserPlus className="size-3.5" aria-hidden /> register
                </Link>
              </div>
            </>
          )}
        </div>
      </Panel>
    </div>
  );
}

function ManagePanel({ file }: { file: FileItem }) {
  const qc = useQueryClient();
  const refresh = useRefreshFiles();
  const toast = useToast();
  const navigate = useNavigate();
  const { data: config } = useConfig();
  const { data: me } = useMe();
  const [description, setDescription] = useState(file.description ?? '');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const live = file.status === 'AVAILABLE' || file.status === 'PENDING_SCAN' || file.status === 'QUARANTINED';
  const isOwnerFile = file.ownership === 'USER';
  // Retention choices mirror the owner's allowance; the server re-validates.
  const retentionOptions: Retention[] =
    me?.user?.role === 'ADMIN' && !config?.retentionOptions.includes(file.retention)
      ? ['FOREVER', 'HOUR_1', 'DAY_1', 'WEEK_1']
      : (config?.retentionOptions ?? []);

  const patch = async (body: Record<string, unknown>, label: string) => {
    setBusy(label);
    try {
      const updated = await api<FileItem>(`/files/${file.publicId}`, { method: 'PATCH', body });
      qc.setQueryData(qk.file(file.publicId), updated);
      refresh();
      toast('Saved');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy('delete');
    try {
      await api(`/files/${file.publicId}`, { method: 'DELETE' });
      refresh();
      toast('File deleted');
      void navigate('/dashboard');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(null);
      setConfirmDelete(false);
    }
  };

  if (!live) return null;

  return (
    <Panel title="manage">
      <div className="space-y-4">
        <div>
          <div className="mb-1.5 text-[10px] uppercase tracking-[0.16em] text-dim">visibility</div>
          <Segmented<Visibility>
            label="Visibility"
            value={file.visibility}
            onChange={(v) => v !== file.visibility && void patch({ visibility: v }, 'visibility')}
            options={[
              { value: 'PRIVATE', label: '■ private' },
              { value: 'PUBLIC', label: '◇ public' },
            ]}
          />
        </div>
        {isOwnerFile ? (
          <div>
            <div className="mb-1.5 text-[10px] uppercase tracking-[0.16em] text-dim">retention (restarts from now)</div>
            <Segmented<Retention>
              label="Retention"
              value={file.retention}
              onChange={(v) => v !== file.retention && void patch({ retention: v }, 'retention')}
              options={retentionOptions.map((r) => ({ value: r, label: RETENTION_SHORT[r], title: RETENTION_LABEL[r] }))}
            />
          </div>
        ) : null}
        <div>
          <label htmlFor="file-description" className="mb-1.5 flex justify-between text-[10px] uppercase tracking-[0.16em] text-dim">
            <span>description</span>
            <span className="text-mute">{description.length}/500</span>
          </label>
          <textarea
            id="file-description"
            rows={2}
            maxLength={500}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="w-full resize-y border border-line-strong bg-bg px-2 py-1.5 text-sm focus:border-accent focus:outline-none"
          />
          <Button size="sm" icon={Save} busy={busy === 'description'} disabled={description === (file.description ?? '')} onClick={() => patch({ description: description || null }, 'description')}>
            save description
          </Button>
        </div>
        <div className="border-t border-line pt-3">
          <Button variant="danger" icon={Trash2} onClick={() => setConfirmDelete(true)}>
            delete file
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        title="delete file"
        message={
          <>
            Permanently delete <span className="text-accent">{file.filename}</span>? The encrypted data and its key are destroyed and
            every share stops working.
          </>
        }
        confirmLabel="delete"
        danger
        busy={busy === 'delete'}
        onConfirm={remove}
        onClose={() => setConfirmDelete(false)}
      />
    </Panel>
  );
}

export function FilePage() {
  const { publicId = '' } = useParams();
  const { data: file, isLoading, error } = useFile(publicId);

  if (isLoading) return <Spinner />;
  if (error instanceof ApiError && (error.status === 404 || error.status === 403)) return <LockedView publicId={publicId} />;
  if (error) return <ErrorBox>{errorMessage(error)}</ErrorBox>;
  if (!file) return null;

  const live = file.status === 'AVAILABLE';
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
      <div className="space-y-4">
        <Panel title="file" right={<VisibilityBadge visibility={file.visibility} />}>
          <div className="space-y-4">
            <div className="flex items-start gap-3">
              <FileIcon category={file.category} className="mt-1 size-7" />
              <div className="min-w-0">
                <h1 className="text-lg break-all text-fg">{file.filename}</h1>
                {file.description ? <p className="mt-1 text-sm whitespace-pre-wrap text-dim">{file.description}</p> : null}
              </div>
            </div>
            <KeyValue
              items={[
                ['size', formatBytes(file.sizeBytes)],
                ['type', file.mimeType],
                ['uploaded', formatDate(file.uploadedAt)],
                ['uploader', file.uploader === 'Anonymous' ? <span className="text-mute">anonymous</span> : file.uploader],
                ['retention', RETENTION_LABEL[file.retention]],
                ['expires', <span className={file.expiresAt ? 'text-warn' : ''}>{file.expiresAt ? `${formatDate(file.expiresAt)} (${expiryLabel(file.expiresAt)})` : 'never'}</span>],
                ['downloads', file.downloadCount],
                ['status', <StatusBadge status={file.status} />],
              ]}
            />
            <div className="flex flex-wrap gap-2 border-t border-line pt-3">
              {file.canDownload ? (
                <LinkButton variant="primary" icon={Download} href={`/api/files/${file.publicId}/download`}>
                  download · {formatBytes(file.sizeBytes)}
                </LinkButton>
              ) : (
                <span className="text-xs text-warn">
                  {file.status === 'PENDING_SCAN' ? 'Awaiting malware scan — not downloadable yet.' : 'This file is not available for download.'}
                </span>
              )}
            </div>
            {live && file.visibility === 'PUBLIC' ? <CopyField label="public link" value={fileLinkFor(file.publicId)} /> : null}
          </div>
        </Panel>
        {file.canManage && file.visibility === 'PRIVATE' && live ? (
          <Panel title="private sharing">
            <SharesManager publicId={file.publicId} live={live} />
          </Panel>
        ) : null}
      </div>
      {file.canManage ? <ManagePanel key={file.publicId + file.visibility + file.retention} file={file} /> : null}
    </div>
  );
}
