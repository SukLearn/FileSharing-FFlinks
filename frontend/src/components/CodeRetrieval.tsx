import { Download, ExternalLink, KeyRound } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../api/client';
import type { FileItem } from '../api/types';
import { expiryLabel, formatBytes } from '../lib/format';
import { Button, ErrorBox, FileIcon, LinkButton, Panel } from './ui';

/** Six-character access code field (letters/digits only, upper-cased). */
export function CodeField({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return (
    <input
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))}
      autoComplete="off"
      spellCheck={false}
      inputMode="text"
      maxLength={6}
      required
      placeholder="······"
      className="h-11 w-44 border border-line-strong bg-bg px-3 text-center text-xl tracking-[0.4em] text-accent uppercase placeholder:text-mute focus:border-accent focus:outline-none"
    />
  );
}

/** Starts a browser download through a same-origin link (cookies included). */
export function startDownload(publicId: string): void {
  const a = document.createElement('a');
  a.href = `/api/files/${encodeURIComponent(publicId)}/download`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * Code-only retrieval: anyone (no account needed) enters the code generated
 * by an anonymous upload and the file downloads immediately.
 */
export function CodeRetrievalPanel() {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<FileItem | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const found = await api<FileItem>('/access/code', { method: 'POST', body: { code } });
      setFile(found);
      setCode('');
      startDownload(found.publicId);
    } catch (err) {
      setFile(null);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="retrieve with access code" right={<KeyRound className="size-4 text-private" aria-hidden />}>
      <div className="space-y-3">
        <p className="text-xs text-dim">
          Got a six-character code for an anonymous upload? Enter it to download the file — no account needed.
        </p>
        <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
          <label htmlFor="retrieve-code" className="sr-only">
            Access code
          </label>
          <CodeField id="retrieve-code" value={code} onChange={setCode} />
          <Button type="submit" variant="primary" icon={Download} busy={busy} disabled={code.length !== 6} className="h-11">
            download
          </Button>
        </form>
        {error ? <ErrorBox>{error}</ErrorBox> : null}
        {file ? (
          <div className="flex flex-wrap items-center gap-3 border border-accent/40 bg-accent/5 px-3 py-2" role="status">
            <FileIcon category={file.category} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm text-fg" title={file.filename}>
                {file.filename}
              </div>
              <div className="text-[11px] text-dim">
                {formatBytes(file.sizeBytes)} · expires {expiryLabel(file.expiresAt)} · download started
              </div>
            </div>
            <LinkButton size="sm" variant="ghost" icon={Download} href={`/api/files/${file.publicId}/download`}>
              again
            </LinkButton>
            <Link to={`/f/${file.publicId}`} className="inline-flex items-center gap-1 text-xs text-accent hover:underline">
              details <ExternalLink className="size-3" aria-hidden />
            </Link>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}
