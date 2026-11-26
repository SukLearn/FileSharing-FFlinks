import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { AuditEntry, Page, SecurityEvent } from '../../api/types';
import { Modal } from '../../components/overlay';
import { Badge, cx, EmptyState, ErrorBox, Pagination, Panel, Segmented, Spinner } from '../../components/ui';
import { formatDate } from '../../lib/format';
import { adminKey } from './shared';

const AUDIT_ACTIONS = [
  'USER_BANNED',
  'USER_UNBANNED',
  'USER_DELETED',
  'USER_LIMITS_CHANGED',
  'FILE_DELETED',
  'FILE_REPLACED',
  'FILE_REPLACEMENT_STARTED',
  'FILE_SETTINGS_CHANGED',
  'FILE_SHARING_REVOKED',
  'SHARE_REVOKED',
  'GRANT_REVOKED',
  'SHARE_CREATED',
  'SETTINGS_CHANGED',
  'STORAGE_RECONCILE_ACTION',
  'MAINTENANCE_RUN',
];

function Chips({ value, options, onChange }: { value: string; options: { value: string; label: string }[]; onChange: (v: string) => void }) {
  return (
    <div className="flex flex-wrap gap-1">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          aria-pressed={o.value === value}
          className={cx(
            'h-6 border px-1.5 text-[10px] uppercase tracking-wider',
            o.value === value ? 'border-accent text-accent' : 'border-line text-mute hover:border-line-strong hover:text-fg',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function JsonView({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="text-mute">—</span>;
  return <pre className="max-h-64 overflow-auto border border-line bg-bg p-2 text-[11px] whitespace-pre-wrap text-dim scrollbar-thin">{JSON.stringify(value, null, 2)}</pre>;
}

export function AdminAudit() {
  const [action, setAction] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<AuditEntry | null>(null);
  const { data, isLoading, error } = useQuery({
    queryKey: adminKey('audit', action, page),
    queryFn: () => api<Page<AuditEntry>>(`/admin/audit?page=${page}${action ? `&action=${action}` : ''}`),
  });
  return (
    <Panel title="administrative audit log · append-only" bodyClassName="p-0">
      <div className="border-b border-line px-3 py-2">
        <Chips
          value={action}
          onChange={(v) => {
            setAction(v);
            setPage(1);
          }}
          options={[{ value: '', label: 'all' }, ...AUDIT_ACTIONS.map((a) => ({ value: a, label: a.toLowerCase().replace(/_/g, ' ') }))]}
        />
      </div>
      {isLoading ? <Spinner /> : error ? <div className="p-3"><ErrorBox>{errorMessage(error)}</ErrorBox></div> : data && data.items.length ? (
        <>
          <div className="overflow-x-auto scrollbar-thin">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-line text-[10px] uppercase tracking-[0.14em] text-mute">
                  <th className="px-3 py-2 font-normal">time</th>
                  <th className="px-2 py-2 font-normal">admin</th>
                  <th className="px-2 py-2 font-normal">action</th>
                  <th className="hidden px-2 py-2 font-normal md:table-cell">target</th>
                  <th className="px-3 py-2 font-normal">result</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((e) => (
                  <tr key={e.id} className="cursor-pointer border-b border-line/70 hover:bg-raised/60" onClick={() => setOpen(e)}>
                    <td className="px-3 py-1.5 whitespace-nowrap text-dim">{formatDate(e.createdAt)}</td>
                    <td className="px-2 py-1.5">{e.adminUsername}</td>
                    <td className="px-2 py-1.5 text-accent">{e.action}</td>
                    <td className="hidden max-w-48 truncate px-2 py-1.5 text-dim md:table-cell">
                      {e.targetType.toLowerCase()} {e.targetId ?? ''}
                    </td>
                    <td className="px-3 py-1.5">
                      <Badge tone={e.result === 'SUCCESS' ? 'accent' : 'danger'}>{e.result.toLowerCase()}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </>
      ) : (
        <EmptyState>no audit entries</EmptyState>
      )}
      <Modal open={open !== null} title={open ? `${open.action} · ${formatDate(open.createdAt)}` : ''} onClose={() => setOpen(null)} wide>
        {open ? (
          <div className="space-y-3 text-sm">
            <p className="text-dim">
              <span className="text-fg">{open.adminUsername}</span> → {open.targetType.toLowerCase()} <span className="text-fg">{open.targetId ?? '—'}</span>
              {open.detail ? <> · {open.detail}</> : null}
            </p>
            <div className="grid gap-3 md:grid-cols-2">
              <div>
                <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">before</div>
                <JsonView value={open.before} />
              </div>
              <div>
                <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">after</div>
                <JsonView value={open.after} />
              </div>
            </div>
          </div>
        ) : null}
      </Modal>
    </Panel>
  );
}

export function AdminSecurity() {
  const [type, setType] = useState('');
  const [severity, setSeverity] = useState<'all' | 'INFO' | 'WARN' | 'HIGH'>('all');
  const [page, setPage] = useState(1);
  const { data, isLoading, error } = useQuery({
    queryKey: adminKey('security', type, severity, page),
    queryFn: () =>
      api<Page<SecurityEvent> & { types: { type: string; count: number }[] }>(
        `/admin/security-events?page=${page}&severity=${severity}${type ? `&type=${type}` : ''}`,
      ),
    refetchInterval: 20_000,
  });
  return (
    <Panel
      title="security events"
      bodyClassName="p-0"
      right={
        <Segmented
          size="xs"
          label="Severity"
          value={severity}
          onChange={(v) => {
            setSeverity(v);
            setPage(1);
          }}
          options={[
            { value: 'all', label: 'all' },
            { value: 'HIGH', label: 'high' },
            { value: 'WARN', label: 'warn' },
            { value: 'INFO', label: 'info' },
          ]}
        />
      }
    >
      {data?.types.length ? (
        <div className="border-b border-line px-3 py-2">
          <Chips
            value={type}
            onChange={(v) => {
              setType(v);
              setPage(1);
            }}
            options={[{ value: '', label: 'all types' }, ...data.types.map((t) => ({ value: t.type, label: `${t.type.toLowerCase().replace(/_/g, ' ')} (${t.count})` }))]}
          />
        </div>
      ) : null}
      {isLoading ? <Spinner /> : error ? <div className="p-3"><ErrorBox>{errorMessage(error)}</ErrorBox></div> : data && data.items.length ? (
        <>
          <div className="overflow-x-auto scrollbar-thin">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-line text-[10px] uppercase tracking-[0.14em] text-mute">
                  <th className="px-3 py-2 font-normal">time</th>
                  <th className="px-2 py-2 font-normal">event</th>
                  <th className="px-2 py-2 font-normal">sev</th>
                  <th className="px-2 py-2 font-normal">source ip</th>
                  <th className="hidden px-3 py-2 font-normal lg:table-cell">subject (redacted)</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((e) => (
                  <tr key={e.id} className="border-b border-line/70">
                    <td className="px-3 py-1.5 whitespace-nowrap text-dim">{formatDate(e.createdAt)}</td>
                    <td className="px-2 py-1.5 text-fg">{e.type}</td>
                    <td className="px-2 py-1.5">
                      <Badge tone={e.severity === 'HIGH' ? 'danger' : e.severity === 'WARN' ? 'warn' : 'dim'}>{e.severity}</Badge>
                    </td>
                    <td className="px-2 py-1.5 text-dim">{e.ip ?? '—'}</td>
                    <td className="hidden max-w-56 truncate px-3 py-1.5 text-mute lg:table-cell">{e.subject ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </>
      ) : (
        <EmptyState>no security events</EmptyState>
      )}
    </Panel>
  );
}
