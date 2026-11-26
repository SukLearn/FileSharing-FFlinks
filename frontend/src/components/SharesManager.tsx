import { useQueryClient } from '@tanstack/react-query';
import { KeyRound, Link2, UserX, XCircle } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../api/client';
import { qk, useShares } from '../api/hooks';
import type { CreatedShare } from '../api/types';
import { formatDate, shareLinkFor, fileLinkFor } from '../lib/format';
import { ConfirmDialog, CopyField, Modal, useToast } from './overlay';
import { Badge, Button, EmptyState, ErrorBox, Spinner, Toggle } from './ui';

/** Owner/admin management of private sharing credentials and recipients. */
export function SharesManager({ publicId, live }: { publicId: string; live: boolean }) {
  const { data, isLoading, error } = useShares(publicId);
  const qc = useQueryClient();
  const toast = useToast();
  const [created, setCreated] = useState<CreatedShare | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'share' | 'grant'; id: string; label: string } | null>(null);

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: qk.shares(publicId) });
    void qc.invalidateQueries({ queryKey: qk.file(publicId) });
    void qc.invalidateQueries({ queryKey: ['files'] });
  };

  const create = async (type: 'LINK' | 'PASSWORD') => {
    setBusy(type);
    try {
      setCreated(await api<CreatedShare>(`/files/${publicId}/shares`, { method: 'POST', body: { type } }));
      refresh();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(null);
    }
  };

  const revoke = async () => {
    if (!confirm) return;
    setBusy('revoke');
    try {
      await api(confirm.kind === 'share' ? `/shares/${confirm.id}` : `/grants/${confirm.id}`, { method: 'DELETE' });
      toast(confirm.kind === 'share' ? 'Share revoked' : 'Recipient access revoked');
      refresh();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  };

  const setSharing = async (enabled: boolean) => {
    setBusy('toggle');
    try {
      await api(`/files/${publicId}`, { method: 'PATCH', body: { sharingEnabled: enabled } });
      toast(enabled ? 'Sharing enabled' : 'Sharing suspended for all recipients');
      refresh();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(null);
    }
  };

  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox>{errorMessage(error)}</ErrorBox>;
  if (!data) return null;
  if (data.visibility === 'PUBLIC') {
    return <p className="text-xs text-dim">Public files are downloadable by anyone; sharing credentials are only used for private files.</p>;
  }

  const active = data.shares.filter((s) => !s.revokedAt);
  const revoked = data.shares.filter((s) => s.revokedAt);

  return (
    <div className="space-y-4">
      <Toggle
        checked={data.sharingEnabled}
        onChange={setSharing}
        disabled={busy !== null}
        label="Sharing enabled"
        description="Turning this off suspends every recipient at once without deleting anything."
      />
      <div className="flex flex-wrap gap-2">
        <Button icon={Link2} busy={busy === 'LINK'} disabled={!live} onClick={() => create('LINK')}>
          new share link
        </Button>
        <Button icon={KeyRound} busy={busy === 'PASSWORD'} disabled={!live} onClick={() => create('PASSWORD')}>
          new access code
        </Button>
      </div>
      <p className="text-[11px] text-mute">
        Recipients must be signed in. A link grants access on its own; an access code is entered on the file page. Credentials are
        stored hashed and shown only once.
      </p>

      {active.length === 0 ? (
        <EmptyState>no active shares</EmptyState>
      ) : (
        <ul className="space-y-2">
          {active.map((s) => (
            <li key={s.id} className="border border-line p-2.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge tone={s.type === 'LINK' ? 'info' : 'private'} icon={s.type === 'LINK' ? Link2 : KeyRound}>
                  {s.type === 'LINK' ? 'link' : 'code'}
                </Badge>
                {s.tokenHint ? <span className="text-dim">{s.tokenHint}…</span> : null}
                <span className="text-mute">created {formatDate(s.createdAt)}</span>
                <span className="text-mute">· used {s.useCount}×</span>
                <Button
                  className="ml-auto"
                  size="xs"
                  variant="danger"
                  icon={XCircle}
                  onClick={() => setConfirm({ kind: 'share', id: s.id, label: s.type === 'LINK' ? 'this share link' : 'this access code' })}
                >
                  revoke
                </Button>
              </div>
              {s.grants.length ? (
                <ul className="mt-2 space-y-1 border-t border-line pt-2">
                  {s.grants.map((g) => (
                    <li key={g.id} className="flex items-center gap-2 text-xs">
                      <span className={g.revokedAt ? 'text-mute line-through' : 'text-fg'}>{g.username}</span>
                      <span className="text-mute">since {formatDate(g.createdAt)}</span>
                      {g.revokedAt ? (
                        <Badge>revoked</Badge>
                      ) : (
                        <Button
                          className="ml-auto"
                          size="xs"
                          variant="ghost"
                          icon={UserX}
                          onClick={() => setConfirm({ kind: 'grant', id: g.id, label: `${g.username}'s access` })}
                        >
                          remove
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1.5 text-[11px] text-mute">not redeemed yet</p>
              )}
            </li>
          ))}
        </ul>
      )}
      {revoked.length ? <p className="text-[11px] text-mute">{revoked.length} revoked credential(s) hidden.</p> : null}

      <Modal open={created !== null} title="share credential created" onClose={() => setCreated(null)} footer={<Button variant="primary" onClick={() => setCreated(null)}>done</Button>}>
        {created ? (
          <div className="space-y-3">
            <p className="text-xs text-warn">Copy it now — it cannot be displayed again. Recipients need an account and must sign in.</p>
            {created.linkToken ? <CopyField label="share link" value={shareLinkFor(created.linkToken)} /> : null}
            {created.accessCode ? (
              <>
                <CopyField label="file page" value={fileLinkFor(publicId)} />
                <CopyField label="access code" value={created.accessCode} large />
              </>
            ) : null}
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={confirm !== null}
        title="revoke access"
        message={`Revoke ${confirm?.label}? It stops working immediately.`}
        confirmLabel="revoke"
        danger
        busy={busy === 'revoke'}
        onConfirm={revoke}
        onClose={() => setConfirm(null)}
      />
    </div>
  );
}
