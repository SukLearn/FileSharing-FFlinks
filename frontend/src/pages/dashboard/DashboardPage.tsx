import { Download, FolderOpen, History, KeyRound, LogOut, Share2, Trash2, User, Users, HardDrive } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { api, errorMessage } from '../../api/client';
import { useAuthActions, useConfig, useMe, useMyFiles, useRefreshFiles, useSharedWithMe } from '../../api/hooks';
import type { FileItem } from '../../api/types';
import { FileTable } from '../../components/FileTable';
import { ConfirmDialog, Modal, useToast } from '../../components/overlay';
import { SharesManager } from '../../components/SharesManager';
import { Tabs, useTab, type TabDef } from '../../components/Tabs';
import { Button, ErrorBox, KeyValue, LinkButton, Meter, Pagination, Panel, Segmented, Spinner, Stat } from '../../components/ui';
import { formatBytes, RETENTION_LABEL } from '../../lib/format';
import { Field } from '../AuthPages';

type Tab = 'files' | 'history' | 'shared' | 'storage' | 'account';
const TABS: TabDef<Tab>[] = [
  { value: 'files', label: 'my files', icon: FolderOpen },
  { value: 'history', label: 'upload history', icon: History },
  { value: 'shared', label: 'shared with me', icon: Users },
  { value: 'storage', label: 'storage', icon: HardDrive },
  { value: 'account', label: 'account', icon: User },
];
type Sort = 'newest' | 'oldest' | 'largest' | 'expiring' | 'name';

function MyFiles({ scope }: { scope: 'active' | 'history' }) {
  const [sort, setSort] = useState<Sort>('newest');
  const [visibility, setVisibility] = useState<'all' | 'public' | 'private'>('all');
  const [page, setPage] = useState(1);
  const { data, isLoading, error } = useMyFiles(scope, sort, visibility, page);
  const [sharing, setSharing] = useState<FileItem | null>(null);
  const [deleting, setDeleting] = useState<FileItem | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = useRefreshFiles();
  const toast = useToast();

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await api(`/files/${deleting.publicId}`, { method: 'DELETE' });
      toast(`${deleting.filename} deleted`);
      refresh();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
      setDeleting(null);
    }
  };

  return (
    <Panel
      title={scope === 'active' ? 'my files' : 'upload history'}
      bodyClassName="p-0"
      right={
        <>
          <Segmented size="xs" label="Visibility filter" value={visibility} onChange={(v) => { setVisibility(v); setPage(1); }} options={[
            { value: 'all', label: 'all' },
            { value: 'public', label: 'public' },
            { value: 'private', label: 'private' },
          ]} />
          <Segmented size="xs" label="Sort" value={sort} onChange={(v) => { setSort(v); setPage(1); }} options={[
            { value: 'newest', label: 'newest' },
            { value: 'oldest', label: 'oldest' },
            { value: 'largest', label: 'largest' },
            { value: 'expiring', label: 'expiring' },
            { value: 'name', label: 'a-z' },
          ]} />
        </>
      }
    >
      {isLoading ? (
        <Spinner />
      ) : error ? (
        <div className="p-3"><ErrorBox>{errorMessage(error)}</ErrorBox></div>
      ) : data ? (
        <>
          <FileTable
            files={data.items}
            showUploader={false}
            showStatus={scope === 'history'}
            empty={scope === 'active' ? 'no files yet — upload something from ~/files' : 'no uploads yet'}
            actions={(f) =>
              f.status === 'EXPIRED' || f.status === 'DELETED' ? (
                <span className="text-[11px] text-mute">{f.status.toLowerCase()}</span>
              ) : (
                <>
                  {f.canDownload ? <LinkButton size="xs" variant="ghost" icon={Download} href={`/api/files/${f.publicId}/download`} aria-label={`Download ${f.filename}`} /> : null}
                  {f.visibility === 'PRIVATE' ? (
                    <Button size="xs" variant="ghost" icon={Share2} onClick={() => setSharing(f)} aria-label={`Share ${f.filename}`}>
                      {f.activeShares ? `${f.activeShares}` : ''}
                    </Button>
                  ) : null}
                  <Button size="xs" variant="danger" icon={Trash2} onClick={() => setDeleting(f)} aria-label={`Delete ${f.filename}`} />
                </>
              )
            }
          />
          <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </>
      ) : null}
      <Modal open={sharing !== null} title={`share · ${sharing?.filename ?? ''}`} onClose={() => { setSharing(null); refresh(); }} wide>
        {sharing ? <SharesManager publicId={sharing.publicId} live={sharing.status === 'AVAILABLE'} /> : null}
      </Modal>
      <ConfirmDialog
        open={deleting !== null}
        title="delete file"
        message={<>Delete <span className="text-accent">{deleting?.filename}</span> permanently?</>}
        confirmLabel="delete"
        danger
        busy={busy}
        onConfirm={remove}
        onClose={() => setDeleting(null)}
      />
    </Panel>
  );
}

function SharedWithMe() {
  const { data, isLoading, error } = useSharedWithMe();
  return (
    <Panel title="shared with me" bodyClassName="p-0">
      {isLoading ? <Spinner /> : error ? <div className="p-3"><ErrorBox>{errorMessage(error)}</ErrorBox></div> : (
        <FileTable
          files={data?.items ?? []}
          empty="nothing has been shared with you yet"
          actions={(f) => <LinkButton size="xs" variant="ghost" icon={Download} href={`/api/files/${f.publicId}/download`} aria-label={`Download ${f.filename}`} />}
        />
      )}
    </Panel>
  );
}

function StorageTab() {
  const { data: config } = useConfig();
  if (!config?.account) return <Spinner />;
  const a = config.account;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <Panel title="your storage">
        <div className="space-y-4">
          {a.maxStorageBytes !== null ? (
            <Meter label="personal allowance" total={a.maxStorageBytes} used={a.usedBytes} reserved={a.reservedBytes} />
          ) : (
            <p className="text-xs text-dim">No personal storage cap: only the global quota applies.</p>
          )}
          <div className="grid grid-cols-2 gap-2">
            <Stat label="used" value={formatBytes(a.usedBytes)} />
            <Stat label="files" value={a.fileCount} hint={a.maxFileCount !== null ? `max ${a.maxFileCount}` : 'unlimited'} />
            <Stat label="max per file" value={formatBytes(config.maxFileSizeBytes)} />
            <Stat label="can upload now" value={formatBytes(config.effectiveMaxUploadBytes)} tone="accent" />
          </div>
          <KeyValue items={[['retention', config.retentionOptions.map((r) => RETENTION_LABEL[r]).join(' · ') || 'none']]} />
        </div>
      </Panel>
      <Panel title="global capacity">
        <Meter total={config.storage.quotaBytes} used={config.storage.usedBytes} reserved={config.storage.reservedBytes} />
      </Panel>
    </div>
  );
}

function AccountTab() {
  const { data: me } = useMe();
  const { reset } = useAuthActions();
  const navigate = useNavigate();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const user = me?.user;
  if (!user) return null;

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (next !== confirm) return setError('New passwords do not match.');
    setBusy('password');
    setError(null);
    try {
      await api('/auth/password', { method: 'POST', body: { currentPassword: current, newPassword: next } });
      setCurrent(''); setNext(''); setConfirm('');
      toast('Password changed — other sessions were signed out');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const logoutAll = async () => {
    setBusy('all');
    try {
      await api('/auth/logout-all', { method: 'POST' });
      await reset();
      void navigate('/');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="grid gap-4 md:grid-cols-2">
      <Panel title="account">
        <div className="space-y-4">
          <KeyValue items={[['username', user.username], ['email', user.email], ['role', user.role.toLowerCase()]]} />
          <Button variant="danger" icon={LogOut} busy={busy === 'all'} onClick={logoutAll}>sign out everywhere</Button>
        </div>
      </Panel>
      <Panel title="change password">
        <form onSubmit={changePassword} className="space-y-3">
          <Field id="cur-pw" label="current password" type="password" value={current} onChange={setCurrent} autoComplete="current-password" maxLength={128} />
          <Field id="new-pw" label="new password" type="password" value={next} onChange={setNext} autoComplete="new-password" minLength={10} maxLength={128} />
          <Field id="new-pw2" label="confirm new password" type="password" value={confirm} onChange={setConfirm} autoComplete="new-password" minLength={10} maxLength={128} />
          {error ? <ErrorBox>{error}</ErrorBox> : null}
          <Button type="submit" variant="primary" icon={KeyRound} busy={busy === 'password'}>update password</Button>
        </form>
      </Panel>
    </div>
  );
}

export function DashboardPage() {
  const [tab, setTab] = useTab(TABS, 'files');
  return (
    <div className="space-y-4">
      <Tabs label="Dashboard sections" tabs={TABS} value={tab} onChange={setTab} />
      {tab === 'files' ? <MyFiles key="active" scope="active" /> : null}
      {tab === 'history' ? <MyFiles key="history" scope="history" /> : null}
      {tab === 'shared' ? <SharedWithMe /> : null}
      {tab === 'storage' ? <StorageTab /> : null}
      {tab === 'account' ? <AccountTab /> : null}
    </div>
  );
}
