import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { AdminSettings as Settings } from '../../api/types';
import { useToast } from '../../components/overlay';
import { Button, ErrorBox, Panel, PresetPicker, Spinner, Toggle } from '../../components/ui';
import { formatBytes } from '../../lib/format';
import { adminKey, COUNT_STEPS, fmtCount, fmtSize, sizePresets } from './shared';

type Draft = Omit<Settings, 'limits' | 'updatedAt'>;

export function AdminSettings() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading, error } = useQuery({ queryKey: adminKey('settings'), queryFn: () => api<Settings>('/admin/settings') });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data) {
      const { limits: _l, updatedAt: _u, ...rest } = data;
      void _l;
      void _u;
      setDraft(rest);
    }
  }, [data]);

  if (isLoading || !draft || !data) return <Spinner />;
  if (error) return <ErrorBox>{errorMessage(error)}</ErrorBox>;
  const { maxFileSizeBytes, globalQuotaBytes } = data.limits;
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft({ ...draft, [k]: v });

  const save = async () => {
    setBusy(true);
    try {
      await api('/admin/settings', { method: 'PUT', body: draft });
      toast('Settings saved');
      void qc.invalidateQueries({ queryKey: adminKey('settings') });
      void qc.invalidateQueries({ queryKey: ['config'] });
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Panel title="access">
        <div className="space-y-4">
          <Toggle checked={draft.registrationEnabled} onChange={(v) => set('registrationEnabled', v)} label="Open registration" description="Allow new accounts to be created from the sign-up page." />
          <Toggle checked={draft.anonymousUploadsEnabled} onChange={(v) => set('anonymousUploadsEnabled', v)} label="Anonymous uploads" description="Visitors without an account may upload (max 24 h retention)." />
          <Toggle checked={draft.publicListingEnabled} onChange={(v) => set('publicListingEnabled', v)} label="Public file listing" description="Show public files on the main page. Direct links keep working." />
        </div>
      </Panel>
      <Panel title="anonymous uploads">
        <div className="space-y-4">
          <div>
            <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">max file size</div>
            <PresetPicker label="anonymous max file size" value={draft.anonymousMaxFileSizeBytes} presets={sizePresets(maxFileSizeBytes)} format={(v) => fmtSize(v)} onChange={(v) => set('anonymousMaxFileSizeBytes', v)} />
          </div>
          <div>
            <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">total anonymous pool</div>
            <PresetPicker label="anonymous pool" value={draft.anonymousTotalStorageBytes} presets={sizePresets(globalQuotaBytes)} format={(v) => fmtSize(v)} onChange={(v) => set('anonymousTotalStorageBytes', v)} />
          </div>
          <p className="text-[11px] text-mute">Caps how much of the global quota anonymous visitors can occupy.</p>
        </div>
      </Panel>
      <Panel title="default user limits">
        <div className="space-y-4">
          <div>
            <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">max file size</div>
            <PresetPicker label="default max file size" value={draft.defaultUserMaxFileSizeBytes} presets={[null, ...sizePresets(maxFileSizeBytes)]} format={(v) => fmtSize(v, 'global')} onChange={(v) => set('defaultUserMaxFileSizeBytes', v)} />
          </div>
          <div>
            <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">storage per user</div>
            <PresetPicker label="default storage" value={draft.defaultUserMaxStorageBytes} presets={[null, ...sizePresets(globalQuotaBytes)]} format={(v) => fmtSize(v, 'unlimited')} onChange={(v) => set('defaultUserMaxStorageBytes', v)} />
          </div>
          <div>
            <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">files per user</div>
            <PresetPicker label="default file count" value={draft.defaultUserMaxFileCount} presets={[null, ...COUNT_STEPS]} format={(v) => fmtCount(v, 'unlimited')} onChange={(v) => set('defaultUserMaxFileCount', v)} />
          </div>
          <p className="text-[11px] text-mute">Applies to accounts without individual overrides.</p>
        </div>
      </Panel>
      <Panel title="hard limits (from server configuration)">
        <div className="space-y-3 text-sm">
          <p>
            global quota <span className="text-accent">{formatBytes(globalQuotaBytes)}</span> · max file <span className="text-accent">{formatBytes(maxFileSizeBytes)}</span>
          </p>
          <p className="text-[11px] text-mute">These come from GLOBAL_QUOTA_BYTES / MAX_FILE_SIZE_BYTES and cannot be exceeded from this panel.</p>
          <Button variant="primary" icon={Save} busy={busy} onClick={save}>
            save settings
          </Button>
        </div>
      </Panel>
    </div>
  );
}
