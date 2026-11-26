import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { FileItem } from '../api/types';
import { expiryLabel, formatBytes, formatDate } from '../lib/format';
import { EmptyState, FileIcon, StatusBadge, VisibilityBadge } from './ui';

export interface FileTableProps {
  files: FileItem[];
  showUploader?: boolean;
  showStatus?: boolean;
  empty?: ReactNode;
  actions?: (file: FileItem) => ReactNode;
  onOpen?: (file: FileItem) => void;
}

/**
 * File-system style listing. Rows link to the file page (or call onOpen).
 * Secondary columns collapse on narrow screens.
 */
export function FileTable({ files, showUploader = true, showStatus, empty, actions, onOpen }: FileTableProps) {
  if (files.length === 0) return <EmptyState>{empty ?? 'no files'}</EmptyState>;
  return (
    <div className="overflow-x-auto scrollbar-thin">
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-line text-[10px] uppercase tracking-[0.14em] text-mute">
            <th className="w-full py-2 pr-2 pl-3 font-normal">name</th>
            <th className="px-2 py-2 text-right font-normal">size</th>
            <th className="hidden px-2 py-2 font-normal md:table-cell">uploaded</th>
            {showUploader ? <th className="hidden px-2 py-2 font-normal lg:table-cell">by</th> : null}
            <th className="hidden px-2 py-2 font-normal sm:table-cell">access</th>
            <th className="hidden px-2 py-2 font-normal md:table-cell">expires</th>
            <th className="hidden px-2 py-2 text-right font-normal lg:table-cell">dl</th>
            {actions ? <th className="py-2 pr-3 pl-2 text-right font-normal">actions</th> : null}
          </tr>
        </thead>
        <tbody>
          {files.map((f) => (
            <tr key={f.publicId} className="group border-b border-line/70 align-top transition-colors hover:bg-raised/60">
              <td className="w-full max-w-0 min-w-36 py-2 pr-2 pl-3">
                <div className="flex items-start gap-2">
                  <FileIcon category={f.category} className="mt-0.5" />
                  <div className="min-w-0">
                    {onOpen ? (
                      <button type="button" onClick={() => onOpen(f)} className="block max-w-full truncate text-left text-fg group-hover:text-accent" title={f.filename}>
                        {f.filename}
                      </button>
                    ) : (
                      <Link to={`/f/${f.publicId}`} className="block truncate text-fg group-hover:text-accent" title={f.filename}>
                        {f.filename}
                      </Link>
                    )}
                    {f.description ? <div className="truncate text-xs text-mute" title={f.description}>{f.description}</div> : null}
                    <div className="mt-0.5 flex flex-wrap gap-1 sm:hidden">
                      <VisibilityBadge visibility={f.visibility} />
                    </div>
                    {showStatus && f.status !== 'AVAILABLE' ? (
                      <div className="mt-1">
                        <StatusBadge status={f.status} />
                      </div>
                    ) : null}
                  </div>
                </div>
              </td>
              <td className="px-2 py-2 text-right whitespace-nowrap text-dim">{formatBytes(f.sizeBytes)}</td>
              <td className="hidden px-2 py-2 whitespace-nowrap text-dim md:table-cell">{formatDate(f.uploadedAt)}</td>
              {showUploader ? (
                <td className="hidden max-w-32 truncate px-2 py-2 text-dim lg:table-cell" title={f.uploader}>
                  {f.uploader === 'Anonymous' ? <span className="text-mute">anonymous</span> : f.uploader}
                </td>
              ) : null}
              <td className="hidden px-2 py-2 sm:table-cell">
                <VisibilityBadge visibility={f.visibility} />
              </td>
              <td className="hidden px-2 py-2 whitespace-nowrap md:table-cell">
                <span className={f.expiresAt ? 'text-warn' : 'text-mute'}>{expiryLabel(f.expiresAt)}</span>
              </td>
              <td className="hidden px-2 py-2 text-right text-dim lg:table-cell">{f.downloadCount}</td>
              {actions ? (
                <td className="py-1.5 pr-3 pl-2">
                  <div className="flex justify-end gap-1">{actions(f)}</div>
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
