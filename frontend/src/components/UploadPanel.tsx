import { CheckCircle2, ExternalLink, FolderOpen, RotateCcw, Trash2, UploadCloud, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from 'react';
import { Link } from 'react-router';
import { useConfig, useRefreshFiles } from '../api/hooks';
import type { Retention, Visibility } from '../api/types';
import { formatBytes, formatDuration, percent, RETENTION_LABEL, RETENTION_SHORT, shareLinkFor, fileLinkFor } from '../lib/format';
import { discardResume, resumeStore, uploadQueue, type ResumeRecord, type UploadTask } from '../lib/uploader';
import { AnonymousNote, CopyField, useToast } from './overlay';
import { Badge, Button, cx, ErrorBox, Panel, ProgressBar, Segmented } from './ui';

const STATE_LABEL: Record<UploadTask['state'], string> = {
  queued: 'QUEUED',
  preparing: 'PREPARING',
  uploading: 'UPLOADING',
  finalizing: 'ENCRYPTING',
  done: 'DONE',
  error: 'FAILED',
  cancelled: 'CANCELLED',
};

function TaskRow({ task }: { task: UploadTask }) {
  const pct = percent(task.uploadedBytes, task.totalBytes);
  const active = ['queued', 'preparing', 'uploading', 'finalizing'].includes(task.state);
  const eta = task.bytesPerSecond > 0 ? (task.totalBytes - task.uploadedBytes) / task.bytesPerSecond : 0;
  const tone = task.state === 'error' ? 'danger' : task.state === 'cancelled' ? 'dim' : task.state === 'finalizing' ? 'warn' : 'accent';
  return (
    <li className="border border-line bg-bg/60 p-2.5">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm text-fg" title={task.file.name}>
            {task.kind === 'replacement' ? <span className="text-warn">[replace] </span> : null}
            {task.file.name}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[11px] text-dim">
            <span
              className={cx(
                task.state === 'done' && 'text-accent',
                task.state === 'error' && 'text-danger',
                (task.state === 'uploading' || task.state === 'finalizing') && 'text-warn',
              )}
            >
              {STATE_LABEL[task.state]}
              {task.resumed && active ? ' · RESUMED' : ''}
            </span>
            <span>
              {formatBytes(task.uploadedBytes)} / {formatBytes(task.totalBytes)}
            </span>
            {task.state === 'uploading' && task.bytesPerSecond > 0 ? (
              <span>
                {formatBytes(task.bytesPerSecond)}/s · eta {formatDuration(eta * 1000)}
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 gap-1">
          {active ? (
            <Button size="xs" variant="ghost" icon={X} onClick={() => uploadQueue.cancel(task.id)} aria-label={`Cancel ${task.file.name}`}>
              cancel
            </Button>
          ) : null}
          {task.state === 'error' ? (
            <Button size="xs" variant="ghost" icon={RotateCcw} onClick={() => uploadQueue.retry(task.id)}>
              retry
            </Button>
          ) : null}
          {!active ? (
            <Button size="xs" variant="subtle" onClick={() => uploadQueue.dismiss(task.id)} aria-label="Dismiss">
              ×
            </Button>
          ) : null}
        </div>
      </div>
      {task.state !== 'done' ? (
        <div className="mt-2 flex items-center gap-2">
          <div className="flex-1">
            <ProgressBar value={task.state === 'finalizing' ? 100 : pct} tone={tone} />
          </div>
          <span className="w-12 text-right text-[11px] text-dim">{pct.toFixed(1)}%</span>
        </div>
      ) : null}
      {task.error ? <p className="mt-2 text-xs text-danger">{task.error}</p> : null}
      {task.state === 'done' && task.result ? (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <CheckCircle2 className="size-4 text-accent" aria-hidden />
            <span className="text-dim">stored &amp; encrypted ·</span>
            <Badge tone={task.result.visibility === 'PUBLIC' ? 'info' : 'private'}>{task.result.visibility.toLowerCase()}</Badge>
            <Link
              to={task.anonymousShare ? `/s#${task.anonymousShare.linkToken}` : `/f/${task.result.publicId}`}
              className="inline-flex items-center gap-1 text-accent hover:underline"
            >
              open <ExternalLink className="size-3" aria-hidden />
            </Link>
          </div>
          {task.result.visibility === 'PUBLIC' ? <CopyField label="file link" value={fileLinkFor(task.result.publicId)} /> : null}
          {task.anonymousShare ? (
            <div className="space-y-2 border border-private/40 bg-private/5 p-2">
              <p className="text-[11px] text-private">
                Shown only once — copy them now. Anyone with the direct link or the access code can download this file until it
                expires, no account needed. The code can be entered in the "retrieve with access code" box on the main page.
              </p>
              <CopyField label="direct link" value={shareLinkFor(task.anonymousShare.linkToken)} />
              <CopyField label="access code" value={task.anonymousShare.accessCode} large />
            </div>
          ) : task.result.visibility === 'PRIVATE' && task.kind === 'new' ? (
            <p className="text-[11px] text-dim">Create share links or access codes from the file page.</p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function UploadPanel() {
  const { data: config } = useConfig();
  const tasks = useSyncExternalStore(uploadQueue.subscribe, uploadQueue.getSnapshot);
  const refresh = useRefreshFiles();
  const toast = useToast();
  const [visibility, setVisibility] = useState<Visibility>('PRIVATE');
  const [retention, setRetention] = useState<Retention | null>(null);
  const [description, setDescription] = useState('');
  const [dragging, setDragging] = useState(false);
  const [rejected, setRejected] = useState<string[]>([]);
  const [resumables, setResumables] = useState<ResumeRecord[]>(() => resumeStore.list());
  const [resumeTarget, setResumeTarget] = useState<ResumeRecord | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const resumeInput = useRef<HTMLInputElement>(null);

  const options = config?.retentionOptions ?? [];
  const effectiveRetention = retention && options.includes(retention) ? retention : (config?.defaultRetention ?? options[0] ?? null);

  useEffect(() => {
    uploadQueue.onSettled = (task) => {
      setResumables(resumeStore.list());
      if (task.state === 'done') {
        refresh();
        toast(`${task.file.name} uploaded`);
      } else if (task.state === 'error') {
        toast(`${task.file.name}: ${task.error}`, 'error');
      }
    };
    return () => {
      uploadQueue.onSettled = undefined;
    };
  }, [refresh, toast]);

  const activeKeys = useMemo(() => new Set(tasks.filter((t) => !['done', 'error', 'cancelled'].includes(t.state)).map((t) => t.file.name + t.file.size)), [tasks]);
  const interrupted = resumables.filter((r) => !activeKeys.has(r.name + r.size));

  const addFiles = (list: FileList | File[]) => {
    if (!config || !effectiveRetention) return;
    const files = Array.from(list);
    const problems: string[] = [];
    const ok: File[] = [];
    for (const f of files) {
      // Client-side checks are only for convenience; the server enforces everything.
      if (f.size === 0) problems.push(`${f.name}: empty files are not accepted`);
      else if (f.size > config.maxFileSizeBytes) problems.push(`${f.name}: exceeds the ${formatBytes(config.maxFileSizeBytes)} per-file limit`);
      else if (f.size > config.effectiveMaxUploadBytes) problems.push(`${f.name}: only ${formatBytes(config.effectiveMaxUploadBytes)} of capacity is available`);
      else ok.push(f);
    }
    setRejected(problems);
    if (ok.length) uploadQueue.add(ok, { visibility, retention: effectiveRetention, description: description.trim() });
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  };

  const finished = tasks.some((t) => ['done', 'error', 'cancelled'].includes(t.state));
  const disabled = !config?.uploadsAllowed;

  return (
    <Panel
      title="upload"
      right={config ? <span className="text-[10px] uppercase tracking-wider text-mute">max {formatBytes(config.maxFileSizeBytes)}/file</span> : null}
    >
      <div className="space-y-4">
        {disabled ? (
          <ErrorBox>{config?.isAnonymous ? 'Anonymous uploads are disabled. Please sign in to upload.' : 'Uploading is disabled for your account.'}</ErrorBox>
        ) : (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={cx(
              'flex flex-col items-center gap-3 border border-dashed px-4 py-7 text-center transition-colors',
              dragging ? 'border-accent bg-accent/5' : 'border-line-strong bg-bg/50',
            )}
          >
            <UploadCloud className={cx('size-8', dragging ? 'text-accent' : 'text-mute')} aria-hidden />
            <div className="text-xs uppercase tracking-[0.2em] text-dim">drop files here</div>
            <Button variant="primary" icon={FolderOpen} onClick={() => fileInput.current?.click()}>
              browse files
            </Button>
            <input
              ref={fileInput}
              type="file"
              multiple
              className="sr-only"
              aria-label="Choose files to upload"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            {config ? (
              <div className="text-[11px] text-mute">
                available now: <span className="text-dim">{formatBytes(config.effectiveMaxUploadBytes)}</span>
              </div>
            ) : null}
          </div>
        )}

        <div className="grid gap-3">
          <div>
            <div className="mb-1.5 text-[10px] uppercase tracking-[0.16em] text-dim">visibility</div>
            <Segmented
              label="Visibility"
              value={visibility}
              onChange={setVisibility}
              options={[
                { value: 'PRIVATE', label: '■ private', title: 'Only you, admins and people you share with' },
                { value: 'PUBLIC', label: '◇ public', title: 'Anyone who can reach this server' },
              ]}
            />
            <p className="mt-1 text-[11px] text-mute">
              {visibility === 'PUBLIC'
                ? 'Listed publicly. Anyone can download without signing in.'
                : config?.isAnonymous
                  ? 'Hidden. You will receive a one-time share link and access code.'
                  : 'Hidden. Share later with links or six-character codes.'}
            </p>
          </div>
          <div>
            <div className="mb-1.5 text-[10px] uppercase tracking-[0.16em] text-dim">retention</div>
            {effectiveRetention ? (
              <Segmented
                label="Retention"
                value={effectiveRetention}
                onChange={(v) => setRetention(v)}
                options={options.map((r) => ({ value: r, label: RETENTION_SHORT[r], title: RETENTION_LABEL[r] }))}
              />
            ) : (
              <span className="text-xs text-dim">—</span>
            )}
            {effectiveRetention ? (
              <p className="mt-1 text-[11px] text-mute">Deleted {effectiveRetention === 'FOREVER' ? 'only when you delete it' : `${RETENTION_LABEL[effectiveRetention]} after the upload completes`}.</p>
            ) : null}
          </div>
          <div>
            <label htmlFor="upload-description" className="mb-1.5 flex justify-between text-[10px] uppercase tracking-[0.16em] text-dim">
              <span>description (optional)</span>
              <span className="text-mute">{description.length}/500</span>
            </label>
            <textarea
              id="upload-description"
              value={description}
              maxLength={500}
              rows={2}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full resize-y border border-line-strong bg-bg px-2 py-1.5 text-sm text-fg placeholder:text-mute focus:border-accent focus:outline-none"
              placeholder="what is this file?"
            />
          </div>
        </div>

        {config?.isAnonymous ? <AnonymousNote /> : null}

        {rejected.length ? (
          <ErrorBox>
            <ul className="space-y-0.5 text-xs">
              {rejected.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </ErrorBox>
        ) : null}

        {interrupted.length ? (
          <div className="border border-warn/40 p-2">
            <div className="mb-1.5 text-[10px] uppercase tracking-[0.16em] text-warn">interrupted uploads</div>
            <ul className="space-y-1.5">
              {interrupted.map((r) => (
                <li key={r.key} className="flex items-center gap-2 text-xs">
                  <span className="min-w-0 flex-1 truncate text-fg" title={r.name}>
                    {r.name} <span className="text-mute">· {formatBytes(r.size)}</span>
                  </span>
                  <Button
                    size="xs"
                    variant="ghost"
                    icon={RotateCcw}
                    onClick={() => {
                      setResumeTarget(r);
                      resumeInput.current?.click();
                    }}
                  >
                    resume
                  </Button>
                  <Button
                    size="xs"
                    variant="subtle"
                    icon={Trash2}
                    aria-label={`Discard ${r.name}`}
                    onClick={async () => {
                      await discardResume(r);
                      setResumables(resumeStore.list());
                      refresh();
                    }}
                  />
                </li>
              ))}
            </ul>
            <p className="mt-1.5 text-[11px] text-mute">Select the same file again to continue where it stopped.</p>
            <input
              ref={resumeInput}
              type="file"
              className="sr-only"
              aria-label="Choose the interrupted file"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file && resumeTarget && !uploadQueue.resume(file, resumeTarget)) {
                  toast('That is not the same file (name, size and date must match).', 'error');
                }
                setResumeTarget(null);
              }}
            />
          </div>
        ) : null}

        {tasks.length ? (
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[10px] uppercase tracking-[0.16em] text-dim">queue</span>
              {finished ? (
                <Button size="xs" variant="subtle" onClick={() => uploadQueue.clearFinished()}>
                  clear finished
                </Button>
              ) : null}
            </div>
            <ul className="space-y-2" aria-live="polite">
              {tasks.map((t) => (
                <TaskRow key={t.id} task={t} />
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
