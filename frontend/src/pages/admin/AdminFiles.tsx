import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, FileUp, ShieldOff, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api, errorMessage } from '../../api/client';
import { useRefreshFiles } from '../../api/hooks';
import type { AdminFileDetail, FileItem, Page } from '../../api/types';
import { FileTable } from '../../components/FileTable';
import { ConfirmDialog, Modal, useToast } from '../../components/overlay';
import { Badge, Button, ErrorBox, KeyValue, LinkButton, Pagination, Panel, ProgressBar, Segmented, Spinner, StatusBadge, VisibilityBadge } from '../../components/ui';
import { expiryLabel, formatBytes, formatDate, percent, RETENTION_LABEL } from '../../lib/format';
import { uploadQueue } from '../../lib/uploader';
import { adminKey } from './shared';

function ReplaceControl({ file, onDone }: { file: FileItem; onDone: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [confirmFile, setConfirmFile] = useState<File | null>(null);
  const tasks = useSyncExternalStore(uploadQueue.subscribe, uploadQueue.getSnapshot);
  const task = tasks.find((t) => t.id === taskId);

  useEffect(() => {
    if (task?.state === 'done') onDone();
  }, [task?.state]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-2">
      <Button icon={FileUp} onClick={() => input.current?.click()} disabled={!!task && !['done', 'error', 'cancelled'].includes(task.state)}>
        replace binary
      </Button>
      <input
        ref={input}
        type="file"
        className="sr-only"
        aria-label="Choose replacement file"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) setConfirmFile(f);
        }}
      />
      {task ? (
        <div className="border border-line p-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-fg">{task.file.name}</span>
            <span className={task.state === 'error' ? 'text-danger' : task.state === 'done' ? 'text-accent' : 'text-warn'}>{task.state.toUpperCase()}</span>
            {['uploading', 'preparing', 'queued'].includes(task.state) ? (
              <Button size="xs" variant="subtle" icon={X} onClick={() => uploadQueue.cancel(task.id)} aria-label="Cancel replacement" />
            ) : null}
          </div>
          <div className="mt-1.5">
            <ProgressBar value={percent(task.uploadedBytes, task.totalBytes)} tone={task.state === 'error' ? 'danger' : 'accent'} />
          </div>
          {task.error ? <p className="mt-1 text-danger">{task.error}</p> : null}
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmFile !== null}
        title="replace file binary"
        message={
          <>
            Replace the contents of <span className="text-accent">{file.filename}</span> ({formatBytes(file.sizeBytes)}) with{' '}
            <span className="text-accent">{confirmFile?.name}</span> ({formatBytes(confirmFile?.size ?? 0)})? The filename, displayed type,
            uploader, dates, visibility, retention and sharing stay unchanged. The current binary stays available until the new one is fully
            stored.
          </>
        }
        confirmLabel="replace"
        danger
        onConfirm={() => {
          if (confirmFile) setTaskId(uploadQueue.addReplacement(confirmFile, file.publicId));
          setConfirmFile(null);
        }}
        onClose={() => setConfirmFile(null)}
      />
    </div>
  );
}

function FileDetailModal({ publicId, onClose }: { publicId: string; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const refreshFiles = useRefreshFiles();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: adminKey('file', publicId),
    queryFn: () => api<AdminFileDetail>(`/admin/files/${publicId}`),
  });
  const [confirm, setConfirm] = useState<'delete' | 'revoke' | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async () => {
    setBusy(true);
    try {
      if (confirm === 'delete') {
        await api(`/admin/files/${publicId}`, { method: 'DELETE' });
        toast('File deleted');
      } else {
        const r = await api<{ revokedShares: number; revokedGrants: number }>(`/admin/files/${publicId}/revoke-sharing`, { method: 'POST' });
        toast(`Revoked ${r.revokedShares} share(s), ${r.revokedGrants} recipient(s)`);
      }
      void refetch();
      refreshFiles();
      void qc.invalidateQueries({ queryKey: ['admin'] });
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  const f = data?.file;
  const live = f ? ['AVAILABLE', 'PENDING_SCAN', 'QUARANTINED'].includes(f.status) && !f.purgedAt : false;

  return (
    <Modal open title={f ? `file · ${f.filename}` : 'file'} onClose={onClose} wide>
      {isLoading ? <Spinner /> : error ? <ErrorBox>{errorMessage(error)}</ErrorBox> : data && f ? (
        <div className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <KeyValue
              items={[
                ['filename', f.filename],
                ['displayed type', f.mimeType],
                ['size (current)', formatBytes(f.sizeBytes)],
                ['sha-256', <code className="text-[11px] break-all text-dim">{f.sha256}</code>],
                ['uploaded', formatDate(f.uploadedAt)],
                ['uploader', `${f.uploader} (${(f.ownership ?? '').toLowerCase()})`],
                ['access', <VisibilityBadge visibility={f.visibility} />],
                ['retention', RETENTION_LABEL[f.retention]],
                ['expires', f.expiresAt ? `${formatDate(f.expiresAt)} (${expiryLabel(f.expiresAt)})` : 'never'],
                ['status', <span className="flex items-center gap-2"><StatusBadge status={f.status} />{f.scanResult ? <span className="text-[11px] text-dim">{f.scanResult}</span> : null}</span>],
                ['sharing', f.sharingEnabled ? 'enabled' : 'disabled'],
                ['downloads', `${f.downloadCount} completed · ${data.downloads.total} attempts`],
              ]}
            />
            <div className="space-y-3">
              {data.storage ? (
                <div className="border border-line p-3">
                  <div className="mb-2 text-[10px] uppercase tracking-[0.16em] text-dim">encrypted storage</div>
                  <KeyValue
                    items={[
                      ['algorithm', data.storage.algorithm],
                      ['key version', `KEK v${data.storage.keyVersion}`],
                      ['binary size', formatBytes(data.storage.currentBinarySizeBytes)],
                      ['on disk', formatBytes(data.storage.encryptedSizeBytes)],
                      ['stored', formatDate(data.storage.storedAt)],
                    ]}
                  />
                </div>
              ) : (
                <p className="text-xs text-mute">Binary purged{f.purgedAt ? ` ${formatDate(f.purgedAt)}` : ''}.</p>
              )}
              {live ? (
                <div className="flex flex-wrap gap-2">
                  {f.canDownload ? <LinkButton size="sm" icon={Download} href={`/api/files/${f.publicId}/download`}>download</LinkButton> : null}
                  {f.visibility === 'PRIVATE' && f.sharingEnabled ? (
                    <Button size="sm" icon={ShieldOff} onClick={() => setConfirm('revoke')}>revoke all sharing</Button>
                  ) : null}
                  <Button size="sm" variant="danger" icon={Trash2} onClick={() => setConfirm('delete')}>delete</Button>
                </div>
              ) : null}
              {live && f.status !== 'PENDING_SCAN' ? <ReplaceControl file={f} onDone={() => { void refetch(); refreshFiles(); }} /> : null}
            </div>
          </div>

          <div>
            <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">replacement history</div>
            {data.replacements.length === 0 ? (
              <p className="text-xs text-mute">never replaced</p>
            ) : (
              <div className="overflow-x-auto border border-line">
                <table className="w-full text-left text-xs">
                  <thead><tr className="border-b border-line text-[10px] uppercase text-mute"><th className="px-2 py-1.5 font-normal">when</th><th className="px-2 py-1.5 font-normal">admin</th><th className="px-2 py-1.5 font-normal">size</th><th className="px-2 py-1.5 font-normal">detected type</th></tr></thead>
                  <tbody>
                    {data.replacements.map((r) => (
                      <tr key={r.id} className="border-b border-line/60">
                        <td className="px-2 py-1.5 text-dim">{formatDate(r.createdAt)}</td>
                        <td className="px-2 py-1.5">{r.admin}</td>
                        <td className="px-2 py-1.5">{formatBytes(r.previousSizeBytes)} → <span className="text-accent">{formatBytes(r.newSizeBytes)}</span></td>
                        <td className="px-2 py-1.5 text-dim">{r.newDetectedMime}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">shares</div>
              {data.shares.length === 0 ? <p className="text-xs text-mute">none</p> : (
                <ul className="space-y-1 text-xs">
                  {data.shares.map((s) => (
                    <li key={s.id} className="flex flex-wrap items-center gap-2">
                      <Badge tone={s.type === 'LINK' ? 'info' : 'private'}>{s.type.toLowerCase()}</Badge>
                      <span className="text-dim">{formatDate(s.createdAt)}</span>
                      <span className="text-dim">{s.activeGrants} recipient(s)</span>
                      {s.revokedAt ? <Badge>revoked</Badge> : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">recent downloads</div>
              {data.downloads.recent.length === 0 ? <p className="text-xs text-mute">none</p> : (
                <ul className="space-y-0.5 text-xs text-dim">
                  {data.downloads.recent.map((d, i) => (
                    <li key={i}>
                      {formatDate(d.at)} · {d.ip ?? '—'} · {formatBytes(d.bytes)} {d.completed ? <span className="text-accent">ok</span> : <span className="text-warn">partial</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === 'delete' ? 'delete file' : 'revoke sharing'}
        message={confirm === 'delete' ? 'Delete this file permanently? The encrypted binary and key material are destroyed.' : 'Revoke every share link, access code and recipient grant of this file?'}
        confirmLabel={confirm === 'delete' ? 'delete' : 'revoke'}
        danger
        busy={busy}
        onConfirm={act}
        onClose={() => setConfirm(null)}
      />
    </Modal>
  );
}

export function AdminFiles({ uploader, onClearUploader }: { uploader: { id: string; name: string } | null; onClearUploader: () => void }) {
  const [visibility, setVisibility] = useState<'all' | 'public' | 'private'>('all');
  const [ownership, setOwnership] = useState<'all' | 'user' | 'anonymous' | 'admin'>('all');
  const [status, setStatus] = useState<'live' | 'all' | 'expired' | 'deleted' | 'quarantined' | 'pending'>('live');
  const [expiration, setExpiration] = useState<'all' | 'permanent' | 'expiring' | 'expired'>('all');
  const [sort, setSort] = useState<'newest' | 'oldest' | 'largest' | 'smallest' | 'expiring'>('newest');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string | null>(null);
  const reset = () => setPage(1);
  const qs = new URLSearchParams({ visibility, ownership, status, expiration, sort, page: String(page) });
  if (uploader) qs.set('uploaderId', uploader.id);
  const { data, isLoading, error } = useQuery({
    queryKey: adminKey('files', qs.toString()),
    queryFn: () => api<Page<FileItem>>(`/admin/files?${qs.toString()}`),
  });

  return (
    <Panel title="files" bodyClassName="p-0">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <Segmented size="xs" label="Status" value={status} onChange={(v) => { setStatus(v); reset(); }} options={[
          { value: 'live', label: 'live' }, { value: 'all', label: 'all' }, { value: 'pending', label: 'scanning' }, { value: 'quarantined', label: 'quarantined' }, { value: 'expired', label: 'expired' }, { value: 'deleted', label: 'deleted' },
        ]} />
        <Segmented size="xs" label="Visibility" value={visibility} onChange={(v) => { setVisibility(v); reset(); }} options={[
          { value: 'all', label: 'any access' }, { value: 'public', label: 'public' }, { value: 'private', label: 'private' },
        ]} />
        <Segmented size="xs" label="Ownership" value={ownership} onChange={(v) => { setOwnership(v); reset(); }} options={[
          { value: 'all', label: 'any owner' }, { value: 'user', label: 'users' }, { value: 'anonymous', label: 'anonymous' }, { value: 'admin', label: 'retained' },
        ]} />
        <Segmented size="xs" label="Expiration" value={expiration} onChange={(v) => { setExpiration(v); reset(); }} options={[
          { value: 'all', label: 'any expiry' }, { value: 'expiring', label: 'expiring' }, { value: 'permanent', label: 'permanent' }, { value: 'expired', label: 'past due' },
        ]} />
        <Segmented size="xs" label="Sort" value={sort} onChange={(v) => { setSort(v); reset(); }} options={[
          { value: 'newest', label: 'newest' }, { value: 'oldest', label: 'oldest' }, { value: 'largest', label: 'largest' }, { value: 'smallest', label: 'smallest' }, { value: 'expiring', label: 'expiring' },
        ]} />
        {uploader ? (
          <Button size="xs" variant="ghost" icon={X} onClick={() => { onClearUploader(); reset(); }}>
            uploader: {uploader.name}
          </Button>
        ) : null}
      </div>
      {isLoading ? <Spinner /> : error ? <div className="p-3"><ErrorBox>{errorMessage(error)}</ErrorBox></div> : data ? (
        <>
          <FileTable files={data.items} showStatus onOpen={(f) => setSelected(f.publicId)} empty="no files match these filters" />
          <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </>
      ) : null}
      {selected ? <FileDetailModal publicId={selected} onClose={() => setSelected(null)} /> : null}
    </Panel>
  );
}
