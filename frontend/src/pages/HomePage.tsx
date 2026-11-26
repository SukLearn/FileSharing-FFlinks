import { Download, Lock } from 'lucide-react';
import { useState } from 'react';
import { useConfig, useMe, usePublicFiles } from '../api/hooks';
import { FileTable } from '../components/FileTable';
import { CodeRetrievalPanel } from '../components/CodeRetrieval';
import { UploadPanel } from '../components/UploadPanel';
import { ErrorBox, LinkButton, Meter, Pagination, Panel, Segmented, Spinner, Stat } from '../components/ui';
import { errorMessage } from '../api/client';
import { formatBytes } from '../lib/format';

type Sort = 'newest' | 'oldest' | 'largest' | 'name';
type TypeFilter = 'all' | 'image' | 'video' | 'audio' | 'document' | 'archive' | 'other';

export function StoragePanel() {
  const { data: config } = useConfig();
  if (!config) return null;
  const s = config.storage;
  return (
    <Panel title="storage">
      <div className="space-y-4">
        <Meter label="global capacity" total={s.quotaBytes} used={s.usedBytes} reserved={s.reservedBytes} />
        {config.account ? (
          <div className="grid grid-cols-2 gap-2">
            <Stat
              label="your usage"
              value={formatBytes(config.account.usedBytes)}
              hint={config.account.maxStorageBytes !== null ? `of ${formatBytes(config.account.maxStorageBytes)}` : 'no personal cap'}
            />
            <Stat
              label="your files"
              value={config.account.fileCount}
              hint={config.account.maxFileCount !== null ? `max ${config.account.maxFileCount}` : 'unlimited'}
            />
          </div>
        ) : null}
        <p className="flex items-start gap-2 text-[11px] text-mute">
          <Lock className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden />
          Files are encrypted at rest with a unique AES-256-GCM key each. The server decrypts them only for authorised downloads.
        </p>
      </div>
    </Panel>
  );
}

function PublicFiles() {
  const [sort, setSort] = useState<Sort>('newest');
  const [type, setType] = useState<TypeFilter>('all');
  const [page, setPage] = useState(1);
  const { data, isLoading, error } = usePublicFiles(sort, type, page);

  return (
    <Panel
      title={
        <>
          public files {data?.enabled ? <span className="text-mute normal-case tracking-normal">({data.total})</span> : null}
        </>
      }
      bodyClassName="p-0"
      right={
        <Segmented
          size="xs"
          label="Sort"
          value={sort}
          onChange={(v) => {
            setSort(v);
            setPage(1);
          }}
          options={[
            { value: 'newest', label: 'newest' },
            { value: 'oldest', label: 'oldest' },
            { value: 'largest', label: 'largest' },
            { value: 'name', label: 'a-z' },
          ]}
        />
      }
    >
      <div className="border-b border-line px-3 py-2">
        <Segmented
          size="xs"
          label="File type"
          value={type}
          onChange={(v) => {
            setType(v);
            setPage(1);
          }}
          options={[
            { value: 'all', label: 'all' },
            { value: 'image', label: 'img' },
            { value: 'video', label: 'video' },
            { value: 'audio', label: 'audio' },
            { value: 'document', label: 'docs' },
            { value: 'archive', label: 'archives' },
            { value: 'other', label: 'other' },
          ]}
        />
      </div>
      {isLoading ? (
        <Spinner />
      ) : error ? (
        <div className="p-3">
          <ErrorBox>{errorMessage(error)}</ErrorBox>
        </div>
      ) : data && !data.enabled ? (
        <p className="p-6 text-center text-xs uppercase tracking-wider text-mute">The public listing is disabled by the administrator.</p>
      ) : data ? (
        <>
          <FileTable
            files={data.items}
            empty="no public files yet"
            actions={(f) => (
              <LinkButton size="xs" variant="ghost" icon={Download} href={`/api/files/${f.publicId}/download`} aria-label={`Download ${f.filename}`}>
                get
              </LinkButton>
            )}
          />
          <Pagination page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </>
      ) : null}
    </Panel>
  );
}

export function HomePage() {
  const { data: me } = useMe();
  return (
    <div className="space-y-4">
      <div className="text-xs text-dim">
        <span className="text-accent">$</span> fflinks --status <span className="text-mute">·</span>{' '}
        {me?.user ? (
          <>
            signed in as <span className="text-fg">{me.user.username}</span>
          </>
        ) : (
          'anonymous session'
        )}
      </div>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
        <div className="space-y-4">
          <UploadPanel />
          <StoragePanel />
        </div>
        <div className="space-y-4">
          <CodeRetrievalPanel />
          <PublicFiles />
        </div>
      </div>
    </div>
  );
}
