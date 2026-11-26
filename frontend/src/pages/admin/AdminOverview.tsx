import { useQuery } from '@tanstack/react-query';
import { api, errorMessage } from '../../api/client';
import type { AdminOverview as Overview } from '../../api/types';
import { Badge, EmptyState, ErrorBox, Meter, Panel, Spinner, Stat } from '../../components/ui';
import { formatBytes } from '../../lib/format';
import { adminKey } from './shared';

export function AdminOverview() {
  const { data, isLoading, error } = useQuery({
    queryKey: adminKey('overview'),
    queryFn: () => api<Overview>('/admin/overview'),
    refetchInterval: 15_000,
  });
  if (isLoading) return <Spinner />;
  if (error) return <ErrorBox>{errorMessage(error)}</ErrorBox>;
  if (!data) return null;
  const s = data.storage;
  const diskUsed = s.disk.totalBytes - s.disk.freeBytes;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-6">
        <Stat label="used" value={formatBytes(s.usedBytes)} hint={`of ${formatBytes(s.quotaBytes)}`} />
        <Stat label="available" value={formatBytes(s.availableBytes)} tone={s.availableBytes < s.quotaBytes * 0.1 ? 'danger' : 'accent'} />
        <Stat label="in transit" value={formatBytes(s.reservedBytes)} hint={`${data.uploads.active} active upload(s)`} />
        <Stat label="files" value={data.files.total} hint={`${data.files.public} public · ${data.files.private} private`} />
        <Stat label="users" value={data.users.total} hint={`${data.users.admins} admin(s)`} />
        <Stat label="banned" value={data.users.banned} tone={data.users.banned ? 'warn' : undefined} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="global quota">
          <div className="space-y-4">
            <Meter total={s.quotaBytes} used={s.usedBytes} reserved={s.reservedBytes} />
            <Meter label="anonymous uploads" total={s.quotaBytes} used={s.anonymousUsedBytes} reserved={s.anonymousReservedBytes} compact />
            <Meter label="physical disk" total={s.disk.totalBytes} used={diskUsed} compact />
            <p className="text-[11px] text-mute">
              The quota is logical ({formatBytes(s.quotaBytes)}); the physical disk has {formatBytes(s.disk.freeBytes)} free. Max file size{' '}
              {formatBytes(s.maxFileSizeBytes)}.
            </p>
          </div>
        </Panel>
        <Panel title="files by status">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {(['AVAILABLE', 'PENDING_SCAN', 'QUARANTINED', 'EXPIRED', 'DELETED'] as const).map((k) => (
              <Stat key={k} label={k.toLowerCase().replace('_', ' ')} value={data.files.byStatus[k] ?? 0} tone={k === 'QUARANTINED' && data.files.byStatus[k] ? 'danger' : undefined} />
            ))}
          </div>
          <p className="mt-2 text-[11px] text-mute">Expired/deleted counts include files whose binary is still awaiting purge.</p>
        </Panel>
      </div>
      <Panel title="security events · last 24h" bodyClassName="p-0">
        {data.security.last24h.length === 0 ? (
          <EmptyState>no security events</EmptyState>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {data.security.last24h.map((e) => (
                <tr key={e.type + e.severity} className="border-b border-line/70">
                  <td className="px-3 py-1.5 text-fg">{e.type}</td>
                  <td className="px-3 py-1.5">
                    <Badge tone={e.severity === 'HIGH' ? 'danger' : e.severity === 'WARN' ? 'warn' : 'dim'}>{e.severity}</Badge>
                  </td>
                  <td className="px-3 py-1.5 text-right text-accent">{e.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}
