import { api, ApiError, getCsrfToken, parse } from '../api/client';
import type { AnonymousShare, Retention, UploadInit, UploadStatus, Visibility } from '../api/types';

/**
 * Chunked, resumable upload engine.
 *
 * - Files are sliced into server-defined chunks and sent with XMLHttpRequest
 *   (for progress events), three chunks in parallel.
 * - Each chunk carries an optional SHA-256 (when WebCrypto is available,
 *   i.e. HTTPS or localhost) so the server can detect corruption in transit.
 * - Transient failures (network, 5xx, 429) are retried with backoff.
 * - Session ids/secrets are remembered in localStorage so an upload
 *   interrupted by a closed tab or a server restart can be resumed by
 *   selecting the same file again. File contents are never stored.
 */

export type TaskState = 'queued' | 'preparing' | 'uploading' | 'finalizing' | 'done' | 'error' | 'cancelled';

export interface UploadOptions {
  visibility: Visibility;
  retention: Retention;
  description: string;
}

export interface UploadTask {
  id: string;
  file: File;
  kind: 'new' | 'replacement';
  target?: string; // publicId for replacements
  options: UploadOptions;
  state: TaskState;
  uploadedBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
  resumed: boolean;
  error?: string;
  result?: UploadStatus['file'];
  anonymousShare?: AnonymousShare | null;
}

export interface ResumeRecord {
  key: string;
  uploadId: string;
  secret: string;
  chunkSize: number;
  totalChunks: number;
  name: string;
  size: number;
  lastModified: number;
  kind: 'new' | 'replacement';
  target?: string;
  options: UploadOptions;
  anonymousShare: AnonymousShare | null;
  createdAt: number;
}

const STORE_KEY = 'fflinks.uploads.v1';
const PARALLEL_CHUNKS = 3;
const MAX_ATTEMPTS = 6;

class CancelledError extends Error {}

// --- resume store ------------------------------------------------------------

function readStore(): Record<string, ResumeRecord> {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Record<string, ResumeRecord>;
  } catch {
    return {};
  }
}

function writeStore(data: Record<string, ResumeRecord>): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(data));
  } catch {
    /* storage unavailable: resume simply won't be offered */
  }
}

export const resumeStore = {
  list(): ResumeRecord[] {
    const week = 7 * 24 * 3600 * 1000;
    return Object.values(readStore())
      .filter((r) => Date.now() - r.createdAt < week)
      .sort((a, b) => b.createdAt - a.createdAt);
  },
  get(key: string): ResumeRecord | undefined {
    return readStore()[key];
  },
  set(rec: ResumeRecord): void {
    const all = readStore();
    all[rec.key] = rec;
    writeStore(all);
  },
  delete(key: string): void {
    const all = readStore();
    delete all[key];
    writeStore(all);
  },
};

export function resumeKey(file: { name: string; size: number; lastModified: number }, kind: string, target: string | undefined, o: UploadOptions): string {
  return [file.name, file.size, file.lastModified, kind, target ?? '', o.visibility, o.retention].join('|');
}

// --- transport --------------------------------------------------------------

interface XhrResult {
  status: number;
  body: unknown;
  retryAfter: number;
}

function putChunk(
  url: string,
  data: Blob,
  headers: Record<string, string>,
  onProgress: (loaded: number) => void,
  register: (xhr: XMLHttpRequest) => () => void,
): Promise<XhrResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const unregister = register(xhr);
    xhr.open('PUT', url);
    xhr.withCredentials = true;
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      unregister();
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON */
      }
      resolve({ status: xhr.status, body, retryAfter: Number(xhr.getResponseHeader('Retry-After') ?? 0) });
    };
    xhr.onerror = () => {
      unregister();
      resolve({ status: 0, body: null, retryAfter: 0 });
    };
    xhr.onabort = () => {
      unregister();
      reject(new CancelledError('cancelled'));
    };
    xhr.send(data);
  });
}

async function sha256Hex(blob: Blob): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return undefined; // insecure context (plain HTTP on a LAN IP)
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isRetryable(status: number): boolean {
  return status === 0 || status === 429 || status === 502 || status === 503 || status === 504 || status === 500;
}

// --- queue -------------------------------------------------------------------

type Listener = () => void;

interface Control {
  cancelled: boolean;
  xhrs: Set<XMLHttpRequest>;
  uploadId?: string;
  secret?: string;
  key?: string;
}

let nextId = 1;

export class UploadQueue {
  private tasks: UploadTask[] = [];
  private listeners = new Set<Listener>();
  private controls = new Map<string, Control>();
  private running = false;
  private lastEmit = 0;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  onSettled?: (task: UploadTask) => void;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): UploadTask[] => this.tasks;

  add(files: File[], options: UploadOptions): void {
    for (const file of files) {
      this.tasks = [...this.tasks, this.newTask(file, 'new', undefined, options)];
    }
    this.emit(true);
    void this.pump();
  }

  addReplacement(file: File, publicId: string): string {
    const task = this.newTask(file, 'replacement', publicId, { visibility: 'PRIVATE', retention: 'FOREVER', description: '' });
    this.tasks = [...this.tasks, task];
    this.emit(true);
    void this.pump();
    return task.id;
  }

  /** Resumes a remembered session with the re-selected file. */
  resume(file: File, record: ResumeRecord): boolean {
    if (file.name !== record.name || file.size !== record.size || file.lastModified !== record.lastModified) return false;
    this.tasks = [...this.tasks, this.newTask(file, record.kind, record.target, record.options)];
    this.emit(true);
    void this.pump();
    return true;
  }

  cancel(id: string): void {
    const ctl = this.controls.get(id);
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return;
    if (task.state === 'queued') {
      this.update(id, { state: 'cancelled' });
      return;
    }
    if (ctl) {
      ctl.cancelled = true;
      for (const xhr of ctl.xhrs) xhr.abort();
    }
  }

  retry(id: string): void {
    const task = this.tasks.find((t) => t.id === id);
    if (!task || (task.state !== 'error' && task.state !== 'cancelled')) return;
    this.update(id, { state: 'queued', error: undefined, uploadedBytes: 0 });
    void this.pump();
  }

  dismiss(id: string): void {
    this.tasks = this.tasks.filter((t) => t.id !== id || ['queued', 'preparing', 'uploading', 'finalizing'].includes(t.state));
    this.emit(true);
  }

  clearFinished(): void {
    this.tasks = this.tasks.filter((t) => !['done', 'error', 'cancelled'].includes(t.state));
    this.emit(true);
  }

  private newTask(file: File, kind: 'new' | 'replacement', target: string | undefined, options: UploadOptions): UploadTask {
    return {
      id: `t${nextId++}`,
      file,
      kind,
      target,
      options,
      state: 'queued',
      uploadedBytes: 0,
      totalBytes: file.size,
      bytesPerSecond: 0,
      resumed: false,
    };
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const next = this.tasks.find((t) => t.state === 'queued');
        if (!next) break;
        await this.run(next);
      }
    } finally {
      this.running = false;
    }
  }

  private update(id: string, patch: Partial<UploadTask>, immediate = true): void {
    this.tasks = this.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t));
    this.emit(immediate);
  }

  private emit(immediate: boolean): void {
    const now = Date.now();
    if (immediate || now - this.lastEmit > 120) {
      this.lastEmit = now;
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      for (const l of this.listeners) l();
    } else if (!this.emitTimer) {
      this.emitTimer = setTimeout(() => {
        this.emitTimer = null;
        this.emit(true);
      }, 120);
    }
  }

  private async run(task: UploadTask): Promise<void> {
    const ctl: Control = { cancelled: false, xhrs: new Set() };
    this.controls.set(task.id, ctl);
    this.update(task.id, { state: 'preparing', error: undefined });
    const file = task.file;
    const key = resumeKey(file, task.kind, task.target, task.options);
    ctl.key = key;

    try {
      let record = resumeStore.get(key);
      let received = new Set<number>();
      let resumed = false;
      if (record) {
        try {
          const status = await api<UploadStatus>(`/uploads/${record.uploadId}`, { headers: { 'X-Upload-Secret': record.secret } });
          if (status.status === 'UPLOADING') {
            received = new Set(status.receivedChunks);
            resumed = true;
          } else {
            resumeStore.delete(key);
            record = undefined;
          }
        } catch {
          resumeStore.delete(key);
          record = undefined;
        }
      }

      if (!record) {
        const init =
          task.kind === 'replacement'
            ? await api<UploadInit>(`/admin/files/${encodeURIComponent(task.target!)}/replacement`, {
                method: 'POST',
                body: { filename: file.name, size: file.size },
              })
            : await api<UploadInit>('/uploads', {
                method: 'POST',
                body: {
                  filename: file.name,
                  size: file.size,
                  visibility: task.options.visibility,
                  retention: task.options.retention,
                  description: task.options.description || undefined,
                },
              });
        record = {
          key,
          uploadId: init.uploadId,
          secret: init.uploadSecret,
          chunkSize: init.chunkSize,
          totalChunks: init.totalChunks,
          name: file.name,
          size: file.size,
          lastModified: file.lastModified,
          kind: task.kind,
          target: task.target,
          options: task.options,
          anonymousShare: init.anonymousShare,
          createdAt: Date.now(),
        };
        resumeStore.set(record);
      }

      const rec = record;
      ctl.uploadId = rec.uploadId;
      ctl.secret = rec.secret;
      if (ctl.cancelled) throw new CancelledError('cancelled');

      const chunkLength = (i: number) => Math.min(rec.chunkSize, file.size - i * rec.chunkSize);
      let confirmed = 0;
      for (const i of received) confirmed += chunkLength(i);
      const inflight = new Map<number, number>();
      const started = Date.now();
      const startBytes = confirmed;
      const report = () => {
        let live = confirmed;
        for (const v of inflight.values()) live += v;
        const elapsed = (Date.now() - started) / 1000;
        this.update(task.id, { uploadedBytes: live, bytesPerSecond: elapsed > 0.5 ? (live - startBytes) / elapsed : 0 }, false);
      };
      this.update(task.id, { state: 'uploading', resumed, anonymousShare: rec.anonymousShare, uploadedBytes: confirmed });

      const pending: number[] = [];
      for (let i = 0; i < rec.totalChunks; i++) if (!received.has(i)) pending.push(i);

      const worker = async () => {
        for (;;) {
          const index = pending.shift();
          if (index === undefined) return;
          await this.sendChunk(rec, index, file, ctl, (loaded) => {
            inflight.set(index, loaded);
            report();
          });
          inflight.delete(index);
          confirmed += chunkLength(index);
          report();
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, pending.length || 1) }, worker));
      if (ctl.cancelled) throw new CancelledError('cancelled');

      this.update(task.id, { state: 'finalizing', uploadedBytes: file.size });
      const headers = { 'X-Upload-Secret': rec.secret };
      await api(`/uploads/${rec.uploadId}/complete`, { method: 'POST', headers });
      let status: UploadStatus;
      for (let delay = 500; ; delay = Math.min(delay * 1.5, 3000)) {
        status = await api<UploadStatus>(`/uploads/${rec.uploadId}`, { headers });
        if (status.status !== 'FINALIZING' && status.status !== 'UPLOADING') break;
        await sleep(delay);
      }
      resumeStore.delete(key);
      if (status.status !== 'COMPLETED') {
        throw new ApiError(409, status.status, status.failureReason ?? `Upload ${status.status.toLowerCase()}`);
      }
      this.update(task.id, { state: 'done', result: status.file });
    } catch (err) {
      if (err instanceof CancelledError || ctl.cancelled) {
        if (ctl.uploadId && ctl.secret) {
          await api(`/uploads/${ctl.uploadId}`, { method: 'DELETE', headers: { 'X-Upload-Secret': ctl.secret } }).catch(() => undefined);
        }
        resumeStore.delete(key);
        this.update(task.id, { state: 'cancelled', error: undefined });
      } else {
        // Keep the resume record for transient failures so "retry" continues.
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) resumeStore.delete(key);
        this.update(task.id, { state: 'error', error: err instanceof Error ? err.message : 'Upload failed' });
      }
    } finally {
      this.controls.delete(task.id);
      const final = this.tasks.find((t) => t.id === task.id);
      if (final) this.onSettled?.(final);
    }
  }

  private async sendChunk(rec: ResumeRecord, index: number, file: File, ctl: Control, onProgress: (n: number) => void) {
    const start = index * rec.chunkSize;
    const blob = file.slice(start, Math.min(start + rec.chunkSize, file.size));
    const checksum = await sha256Hex(blob);
    for (let attempt = 1; ; attempt++) {
      if (ctl.cancelled) throw new CancelledError('cancelled');
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'X-Upload-Secret': rec.secret,
        'X-CSRF-Token': await getCsrfToken(),
      };
      if (checksum) headers['X-Chunk-Sha256'] = checksum;
      const res = await putChunk(`/api/uploads/${rec.uploadId}/chunks/${index}`, blob, headers, onProgress, (xhr) => {
        ctl.xhrs.add(xhr);
        return () => ctl.xhrs.delete(xhr);
      });
      if (res.status === 200) return;
      const body = (res.body ?? {}) as { error?: { code?: string; message?: string } };
      if (res.status === 403 && body.error?.code === 'CSRF_FAILED') {
        await getCsrfToken(true);
        continue;
      }
      if (!isRetryable(res.status) || attempt >= MAX_ATTEMPTS) {
        throw new ApiError(res.status, body.error?.code ?? `HTTP_${res.status}`, body.error?.message ?? 'Network error while uploading');
      }
      onProgress(0);
      const backoff = res.retryAfter > 0 ? res.retryAfter * 1000 : Math.min(1000 * 2 ** (attempt - 1), 15_000);
      await sleep(backoff);
    }
  }
}

export const uploadQueue = new UploadQueue();

/** Abandons a remembered session the user no longer wants to resume. */
export async function discardResume(record: ResumeRecord): Promise<void> {
  resumeStore.delete(record.key);
  await fetch(`/api/uploads/${record.uploadId}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { 'X-Upload-Secret': record.secret, 'X-CSRF-Token': await getCsrfToken() },
  })
    .then(parse)
    .catch(() => undefined);
}
