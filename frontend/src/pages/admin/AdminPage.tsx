import { Database, FileStack, LayoutDashboard, ScrollText, Settings, ShieldAlert, Users } from 'lucide-react';
import { useState } from 'react';
import { Tabs, useTab, type TabDef } from '../../components/Tabs';
import { AdminFiles } from './AdminFiles';
import { AdminAudit, AdminSecurity } from './AdminLogs';
import { AdminOverview } from './AdminOverview';
import { AdminSettings } from './AdminSettings';
import { AdminStorage } from './AdminStorage';
import { AdminUsers } from './AdminUsers';

type Tab = 'overview' | 'users' | 'files' | 'audit' | 'security' | 'settings' | 'storage';
const TABS: TabDef<Tab>[] = [
  { value: 'overview', label: 'overview', icon: LayoutDashboard },
  { value: 'users', label: 'users', icon: Users },
  { value: 'files', label: 'files', icon: FileStack },
  { value: 'audit', label: 'audit log', icon: ScrollText },
  { value: 'security', label: 'security', icon: ShieldAlert },
  { value: 'settings', label: 'settings', icon: Settings },
  { value: 'storage', label: 'storage', icon: Database },
];

export function AdminPage() {
  const [tab, setTab] = useTab(TABS, 'overview');
  const [uploader, setUploader] = useState<{ id: string; name: string } | null>(null);
  return (
    <div className="space-y-4">
      <div className="text-xs text-dim">
        <span className="text-warn">#</span> fflinks-admin <span className="text-mute">· every action here is recorded in the audit log</span>
      </div>
      <Tabs label="Administration sections" tabs={TABS} value={tab} onChange={setTab} />
      {tab === 'overview' ? <AdminOverview /> : null}
      {tab === 'users' ? (
        <AdminUsers
          onViewFiles={(id, name) => {
            setUploader({ id, name });
            setTab('files');
          }}
        />
      ) : null}
      {tab === 'files' ? <AdminFiles uploader={uploader} onClearUploader={() => setUploader(null)} /> : null}
      {tab === 'audit' ? <AdminAudit /> : null}
      {tab === 'security' ? <AdminSecurity /> : null}
      {tab === 'settings' ? <AdminSettings /> : null}
      {tab === 'storage' ? <AdminStorage /> : null}
    </div>
  );
}
