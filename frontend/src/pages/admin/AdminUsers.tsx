import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, FolderSearch, Save, ShieldCheck, Trash2, Undo2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { AdminSettings, AdminUser, AdminUserDetail, LimitOverride, Page, Retention } from '../../api/types';
import { FileTable } from '../../components/FileTable';
import { ConfirmDialog, Modal, useToast } from '../../components/overlay';
import { Badge, Button, cx, EmptyState, ErrorBox, KeyValue, Meter, Pagination, Panel, PresetPicker, Segmented, Spinner, Stat, Toggle } from '../../components/ui';
import { formatBytes, formatDate, RETENTION_SHORT } from '../../lib/format';
import { adminKey, COUNT_STEPS, fmtCount, fmtSize, sizePresets } from './shared';

const ALL_RETENTIONS: Retention[] = ['FOREVER', 'HOUR_1', 'DAY_1', 'WEEK_1'];

function LimitsEditor({ detail, onSaved }: { detail: AdminUserDetail; onSaved: () => void }) {
  const { data: settings } = useQuery({ queryKey: adminKey('settings'), queryFn: () => api<AdminSettings>('/admin/settings') });
  const toast = useToast();
  const init: LimitOverride = detail.limits.override ?? {
    maxFileSizeBytes: null,
    maxStorageBytes: null,
    maxFileCount: null,
    uploadsAllowed: true,
    allowedRetentions: ALL_RETENTIONS,
  };
  const [draft, setDraft] = useState<LimitOverride>(init);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(init), [detail]); // eslint-disable-line react-hooks/exhaustive-deps

  const maxFile = settings?.limits.maxFileSizeBytes ?? 3 * 1024 ** 3;
  const quota = settings?.limits.globalQuotaBytes ?? 10 * 1024 ** 3;
  const filePresets: (number | null)[] = [null, ...sizePresets(maxFile)];
  const storagePresets: (number | null)[] = [null, ...sizePresets(quota)];
  const countPresets: (number | null)[] = [null, ...COUNT_STEPS];

  const save = async () => {
    setBusy(true);
    try {
      await api(`/admin/users/${detail.user.id}/limits`, { method: 'PUT', body: draft });
      toast('Limits updated');
      onSaved();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const toggleRetention = (r: Retention) =>
    setDraft((d) => ({
      ...d,
      allowedRetentions: d.allowedRetentions.includes(r) ? d.allowedRetentions.filter((x) => x !== r) : [...d.allowedRetentions, r],
    }));

  return (
    <div className="space-y-3">
      <div>
        <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">max file size</div>
        <PresetPicker label="max file size" value={draft.maxFileSizeBytes} presets={filePresets} format={(v) => fmtSize(v)} onChange={(v) => setDraft({ ...draft, maxFileSizeBytes: v })} />
      </div>
      <div>
        <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">total storage</div>
        <PresetPicker label="total storage" value={draft.maxStorageBytes} presets={storagePresets} format={(v) => fmtSize(v)} onChange={(v) => setDraft({ ...draft, maxStorageBytes: v })} />
      </div>
      <div>
        <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">max files</div>
        <PresetPicker label="max files" value={draft.maxFileCount} presets={countPresets} format={(v) => fmtCount(v)} onChange={(v) => setDraft({ ...draft, maxFileCount: v })} />
      </div>
      <div>
        <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">retention options</div>
        <div className="flex flex-wrap gap-1">
          {ALL_RETENTIONS.map((r) => {
            const on = draft.allowedRetentions.includes(r);
            return (
              <button
                key={r}
                type="button"
                role="checkbox"
                aria-checked={on}
                onClick={() => toggleRetention(r)}
                className={cx('h-7 border px-2.5 text-[11px] uppercase tracking-wider', on ? 'border-accent bg-accent/10 text-accent' : 'border-line-strong text-mute')}
              >
                {on ? '☑' : '☐'} {RETENTION_SHORT[r]}
              </button>
            );
          })}
        </div>
      </div>
      <Toggle checked={draft.uploadsAllowed} onChange={(v) => setDraft({ ...draft, uploadsAllowed: v })} label="Uploads allowed" />
      <p className="text-[11px] text-mute">"default" inherits the global defaults. The global 10 GB quota and 3 GB per-file limit always apply.</p>
      <Button variant="primary" icon={Save} busy={busy} onClick={save} disabled={draft.allowedRetentions.length === 0}>
        save limits
      </Button>
    </div>
  );
}

function UserDetailModal({ userId, onClose, onViewFiles }: { userId: string; onClose: () => void; onViewFiles: (id: string, name: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: adminKey('user', userId),
    queryFn: () => api<AdminUserDetail>(`/admin/users/${userId}`),
  });
  const [confirm, setConfirm] = useState<'ban' | 'unban' | 'delete' | null>(null);
  const [fileAction, setFileAction] = useState<'retain' | 'delete'>('retain');
  const [busy, setBusy] = useState(false);

  const act = async () => {
    if (!confirm || !data) return;
    setBusy(true);
    try {
      if (confirm === 'delete') {
        await api(`/admin/users/${userId}?files=${fileAction}`, { method: 'DELETE' });
        toast(`User ${data.user.username} deleted`);
        void qc.invalidateQueries({ queryKey: ['admin'] });
        onClose();
      } else {
        await api(`/admin/users/${userId}/${confirm}`, { method: 'POST' });
        toast(confirm === 'ban' ? 'User banned and signed out' : 'User unbanned');
        void refetch();
        void qc.invalidateQueries({ queryKey: adminKey('users') });
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  return (
    <Modal open title={data ? `user · ${data.user.username}` : 'user'} onClose={onClose} wide>
      {isLoading ? <Spinner /> : error ? <ErrorBox>{errorMessage(error)}</ErrorBox> : data ? (
        <div className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-3">
              <KeyValue
                items={[
                  ['username', data.user.username],
                  ['email', data.user.email],
                  ['role', data.user.role === 'ADMIN' ? <Badge tone="warn" icon={ShieldCheck}>admin</Badge> : 'user'],
                  ['status', data.user.status === 'BANNED' ? <Badge tone="danger">banned {formatDate(data.user.bannedAt)}</Badge> : <Badge tone="accent">active</Badge>],
                  ['created', formatDate(data.user.createdAt)],
                  ['last login', formatDate(data.user.lastLoginAt)],
                  ['sessions', data.user.activeSessions],
                ]}
              />
              <div className="grid grid-cols-2 gap-2">
                <Stat label="stored" value={formatBytes(data.usage.usedBytes)} />
                <Stat label="files" value={data.usage.fileCount} hint={`${data.usage.pendingUploads} uploading`} />
              </div>
              {data.limits.effective.maxStorageBytes !== null ? (
                <Meter label="allowance" total={data.limits.effective.maxStorageBytes} used={data.usage.usedBytes} reserved={data.usage.reservedBytes} compact />
              ) : null}
              <div className="flex flex-wrap gap-2 border-t border-line pt-3">
                <Button size="sm" icon={FolderSearch} onClick={() => onViewFiles(data.user.id, data.user.username)}>view files</Button>
                {data.user.role !== 'ADMIN' ? (
                  data.user.status === 'BANNED' ? (
                    <Button size="sm" icon={Undo2} onClick={() => setConfirm('unban')}>unban</Button>
                  ) : (
                    <Button size="sm" variant="danger" icon={Ban} onClick={() => setConfirm('ban')}>ban</Button>
                  )
                ) : null}
                {data.user.role !== 'ADMIN' ? (
                  <Button size="sm" variant="danger" icon={Trash2} onClick={() => setConfirm('delete')}>delete user</Button>
                ) : null}
              </div>
            </div>
            <div className="border border-line p-3">
              <div className="mb-2 text-[10px] uppercase tracking-[0.16em] text-dim">upload restrictions</div>
              <LimitsEditor detail={data} onSaved={() => void refetch()} />
            </div>
          </div>
          <div>
            <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">upload history (latest 50)</div>
            <div className="border border-line">
              <FileTable files={data.uploadHistory} showUploader={false} showStatus empty="no uploads" />
            </div>
          </div>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === 'delete' ? 'delete user' : confirm === 'ban' ? 'ban user' : 'unban user'}
        message={
          confirm === 'delete'
            ? `Delete ${data?.user.username}? This cannot be undone. Choose what happens to their files:`
            : confirm === 'ban'
              ? `Ban ${data?.user.username}? All sessions end immediately and uploads in progress are cancelled.`
              : `Restore access for ${data?.user.username}?`
        }
        confirmLabel={confirm ?? 'confirm'}
        danger={confirm !== 'unban'}
        busy={busy}
        onConfirm={act}
        onClose={() => setConfirm(null)}
      >
        {confirm === 'delete' ? (
          <Segmented
            label="File handling"
            value={fileAction}
            onChange={setFileAction}
            options={[
              { value: 'retain', label: 'keep files (admin-owned)' },
              { value: 'delete', label: 'delete files' },
            ]}
          />
        ) : null}
      </ConfirmDialog>
    </Modal>
  );
}

export function AdminUsers({ onViewFiles }: { onViewFiles: (id: string, name: string) => void }) {
  const [status, setStatus] = useState<'all' | 'active' | 'banned'>('all');
  const [role, setRole] = useState<'all' | 'user' | 'admin'>('all');
  const [sort, setSort] = useState<'newest' | 'oldest' | 'name' | 'usage'>('newest');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string | null>(null);
  const { data, isLoading, error } = useQuery({
    queryKey: adminKey('users', status, role, sort, page),
    queryFn: () => api<Page<AdminUser>>(`/admin/users?status=${status}&role=${role}&sort=${sort}&page=${page}`),
  });

  return (
    <Panel
      title="users"
      bodyClassName="p-0"
      right={
        <>
          <Segmented size="xs" label="Status" value={status} onChange={(v) => { setStatus(v); setPage(1); }} options={[{ value: 'all', label: 'all' }, { value: 'active', label: 'active' }, { value: 'banned', label: 'banned' }]} />
          <Segmented size="xs" label="Role" value={role} onChange={(v) => { setRole(v); setPage(1); }} options={[{ value: 'all', label: 'any role' }, { value: 'user', label: 'users' }, { value: 'admin', label: 'admins' }]} />
          <Segmented size="xs" label="Sort" value={sort} onChange={(v) => { setSort(v); setPage(1); }} options={[{ value: 'newest', label: 'newest' }, { value: 'oldest', label: 'oldest' }, { value: 'name', label: 'a-z' }, { value: 'usage', label: 'usage' }]} />
        </>
      }
    >
      {isLoading ? <Spinner /> : error ? <div className="p-3"><ErrorBox>{errorMessage(error)}</ErrorBox></div> : data && data.items.length ? (
        <>
          <div className="overflow-x-auto scrollbar-thin">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line text-[10px] uppercase tracking-[0.14em] text-mute">
                  <th className="px-3 py-2 font-normal">user</th>
                  <th className="hidden px-2 py-2 font-normal md:table-cell">email</th>
                  <th className="px-2 py-2 font-normal">status</th>
                  <th className="px-2 py-2 text-right font-normal">stored</th>
                  <th className="hidden px-2 py-2 text-right font-normal sm:table-cell">files</th>
                  <th className="hidden px-3 py-2 font-normal lg:table-cell">last login</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((u) => (
                  <tr key={u.id} onClick={() => setSelected(u.id)} className="cursor-pointer border-b border-line/70 hover:bg-raised/60">
                    <td className="px-3 py-2">
                      <button type="button" className="text-fg hover:text-accent" onClick={(e) => { e.stopPropagation(); setSelected(u.id); }}>
                        {u.username}
                      </button>{' '}
                      {u.role === 'ADMIN' ? <Badge tone="warn">admin</Badge> : null}
                    </td>
                    <td className="hidden max-w-56 truncate px-2 py-2 text-dim md:table-cell">{u.email}</td>
                    <td className="px-2 py-2">{u.status === 'BANNED' ? <Badge tone="danger">banned</Badge> : <Badge tone="accent">active</Badge>}</td>
                    <td className="px-2 py-2 text-right text-dim">{formatBytes(u.usedBytes)}</td>
                    <td className="hidden px-2 py-2 text-right text-dim sm:table-cell">{u.fileCount}</td>
                    <td className="hidden px-3 py-2 text-dim lg:table-cell">{formatDate(u.lastLoginAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </>
      ) : (
        <EmptyState>no users match</EmptyState>
      )}
      {selected ? (
        <UserDetailModal
          userId={selected}
          onClose={() => setSelected(null)}
          onViewFiles={(id, name) => {
            setSelected(null);
            onViewFiles(id, name);
          }}
        />
      ) : null}
    </Panel>
  );
}
