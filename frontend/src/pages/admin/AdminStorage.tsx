import { useQueryClient } from '@tanstack/react-query';
import { Play, ScanSearch, Wrench } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { ReconcileReport } from '../../api/types';
import { ConfirmDialog, useToast } from '../../components/overlay';
import { Button, ErrorBox, Panel, Stat } from '../../components/ui';
import { formatBytes, formatDate } from '../../lib/format';

const ACTIONS: { action: string; label: string; issue: string; text: string; danger?: boolean }[] = [
  { action: 'QUARANTINE_ORPHAN_BINARIES', label: 'quarantine orphan binaries', issue: 'orphanBinaries', text: 'Move encrypted files that have no database record into the orphaned/ directory. Nothing is deleted.' },
  { action: 'MARK_MISSING_UNAVAILABLE', label: 'mark missing files unavailable', issue: 'missingBinaries', text: 'Quarantine database records whose encrypted binary is missing so they stop being offered for download.' },
  { action: 'RELEASE_STALE_RESERVATIONS', label: 'release stale reservations', issue: 'staleReservations', text: 'Release capacity reserved by uploads that are no longer active.' },
  { action: 'REMOVE_ORPHAN_TEMP', label: 'remove orphan temp data', issue: 'orphanTempDirs', text: 'Delete temporary chunk directories that belong to no active upload.' },
  { action: 'DELETE_DANGLING_KEYS', label: 'delete dangling key records', issue: 'danglingKeys', text: 'Delete wrapped-key records with neither a file, an active upload nor a binary on disk.' },
  { action: 'PURGE_ORPHANED_DIRECTORY', label: 'purge orphaned directory', issue: 'quarantinedOrphans', text: 'Permanently delete every file previously moved to orphaned/. This cannot be undone.', danger: true },
];

export function AdminStorage() {
  const qc = useQueryClient();
  const toast = useToast();
  const [report, setReport] = useState<ReconcileReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const [confirm, setConfirm] = useState<(typeof ACTIONS)[number] | null>(null);
  const [busy, setBusy] = useState(false);
  const [maintenance, setMaintenance] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const scan = async () => {
    setScanning(true);
    setError(null);
    try {
      setReport(await api<ReconcileReport>('/admin/storage/reconcile', { method: 'POST' }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setScanning(false);
    }
  };

  const apply = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      const res = await api<{ affected: number; report: ReconcileReport }>('/admin/storage/reconcile/actions', { method: 'POST', body: { action: confirm.action } });
      setReport(res.report);
      toast(`${confirm.label}: ${res.affected} item(s)`);
      void qc.invalidateQueries({ queryKey: ['admin'] });
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  const runMaintenance = async () => {
    setBusy(true);
    try {
      const res = await api<{ report: Record<string, unknown> | null; skipped: boolean }>('/admin/maintenance/run', { method: 'POST' });
      setMaintenance(res.report ?? { skipped: 'another instance is running maintenance' });
      void qc.invalidateQueries();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const s = report?.summary;
  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="reconciliation">
          <div className="space-y-3 text-sm">
            <p className="text-xs text-dim">
              Compares database records with the encrypted files on disk. Scanning is read-only; each fix below is a separate, audited action.
            </p>
            <Button variant="primary" icon={ScanSearch} busy={scanning} onClick={scan}>
              run scan
            </Button>
            {error ? <ErrorBox>{error}</ErrorBox> : null}
            {report ? <p className="text-[11px] text-mute">report generated {formatDate(report.generatedAt)}</p> : null}
          </div>
        </Panel>
        <Panel title="maintenance">
          <div className="space-y-3 text-sm">
            <p className="text-xs text-dim">
              Runs the background worker now: expire and purge files, recover interrupted finalisations, clean sessions and temporary data.
            </p>
            <Button icon={Play} busy={busy && !confirm} onClick={runMaintenance}>
              run maintenance now
            </Button>
            {maintenance ? (
              <pre className="max-h-48 overflow-auto border border-line bg-bg p-2 text-[11px] text-dim scrollbar-thin">{JSON.stringify(maintenance, null, 2)}</pre>
            ) : null}
          </div>
        </Panel>
      </div>

      {s ? (
        <>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <Stat label="db files" value={s.databaseFiles} />
            <Stat label="blobs on disk" value={s.diskBlobs} hint={formatBytes(s.diskBytes)} />
            <Stat label="logical usage" value={formatBytes(s.logicalUsedBytes)} hint={`+${formatBytes(s.reservedBytes)} reserved`} />
            {(() => {
              const issues = s.missingBinaries + s.sizeMismatches + s.filesWithoutBlob + s.orphanBinaries + s.danglingKeys + s.orphanTempDirs + s.staleReservations;
              return <Stat label="issues" value={issues} tone={issues ? 'warn' : 'accent'} />;
            })()}
          </div>
          <Panel title="findings & actions">
            <ul className="space-y-3">
              {[
                ['missingBinaries', 'files whose binary is missing'],
                ['sizeMismatches', 'blobs with unexpected size'],
                ['filesWithoutBlob', 'live files without key material'],
                ['orphanBinaries', 'binaries without a database record'],
                ['danglingKeys', 'key records without binary'],
                ['orphanTempDirs', 'orphan temporary upload directories'],
                ['staleReservations', 'stale storage reservations'],
                ['quarantinedOrphans', 'files in orphaned/'],
              ].map(([key, label]) => {
                const count = s[key] ?? 0;
                const action = ACTIONS.find((a) => a.issue === key);
                return (
                  <li key={key} className="border-b border-line/70 pb-2">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className={count ? 'text-warn' : 'text-accent'}>{count ? `[${count}]` : '[ok]'}</span>
                      <span className="text-fg">{label}</span>
                      {action && count > 0 ? (
                        <Button className="ml-auto" size="xs" variant={action.danger ? 'danger' : 'ghost'} icon={Wrench} onClick={() => setConfirm(action)}>
                          {action.label}
                        </Button>
                      ) : null}
                    </div>
                    {count > 0 && report.issues[key]?.length ? (
                      <pre className="mt-1 max-h-32 overflow-auto bg-bg p-1.5 text-[10px] text-mute scrollbar-thin">
                        {report.issues[key].slice(0, 20).map((i) => JSON.stringify(i)).join('\n')}
                      </pre>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </Panel>
        </>
      ) : null}

      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.label ?? ''}
        message={confirm?.text}
        confirmLabel="apply"
        danger={confirm?.danger}
        busy={busy}
        onConfirm={apply}
        onClose={() => setConfirm(null)}
      />
    </div>
  );
}
