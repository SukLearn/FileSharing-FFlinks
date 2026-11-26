import { Check, Copy, Info, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, cx } from './ui';

// --- Modal ------------------------------------------------------------------

export function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'Tab' && dialogRef.current) {
        const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    setTimeout(() => dialogRef.current?.querySelector<HTMLElement>('[data-autofocus], button, input')?.focus(), 0);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      previous?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-3 pt-[8vh] backdrop-blur-[2px]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cx('w-full border border-line-strong bg-panel shadow-2xl shadow-black', wide ? 'max-w-4xl' : 'max-w-lg')}
      >
        <header className="flex items-center justify-between border-b border-line px-3 py-2">
          <h2 id={titleId} className="text-xs uppercase tracking-[0.18em] text-fg">
            <span className="text-accent">▍</span> {title}
          </h2>
          <button type="button" onClick={onClose} className="text-dim hover:text-accent" aria-label="Close dialog">
            <X className="size-4" />
          </button>
        </header>
        <div className="max-h-[75vh] overflow-y-auto p-4 scrollbar-thin">{children}</div>
        {footer ? <footer className="flex flex-wrap justify-end gap-2 border-t border-line px-3 py-2">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'confirm',
  danger,
  busy,
  onConfirm,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  return (
    <Modal
      open={open}
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            cancel
          </Button>
          <Button variant={danger ? 'danger' : 'primary'} busy={busy} onClick={onConfirm} data-autofocus>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <div>{message}</div>
        {children}
      </div>
    </Modal>
  );
}

// --- Toasts -----------------------------------------------------------------

interface ToastItem {
  id: number;
  text: string;
  tone: 'ok' | 'error' | 'info';
}

const ToastContext = createContext<(text: string, tone?: ToastItem['tone']) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((text: string, tone: ToastItem['tone'] = 'ok') => {
    const id = Date.now() + Math.random();
    setItems((list) => [...list.slice(-3), { id, text, tone }]);
    setTimeout(() => setItems((list) => list.filter((t) => t.id !== id)), tone === 'error' ? 7000 : 4000);
  }, []);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed right-3 bottom-10 z-[60] flex w-[min(24rem,calc(100vw-1.5rem))] flex-col gap-2" aria-live="polite">
        {items.map((t) => (
          <div
            key={t.id}
            className={cx(
              'pointer-events-auto border bg-panel px-3 py-2 text-xs shadow-lg shadow-black',
              t.tone === 'ok' && 'border-accent/60 text-accent',
              t.tone === 'error' && 'border-danger/60 text-danger',
              t.tone === 'info' && 'border-info/60 text-info',
            )}
          >
            <span className="mr-2 text-mute">{t.tone === 'error' ? '[ERR]' : t.tone === 'info' ? '[INF]' : '[ OK]'}</span>
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

// --- Copyable secrets ------------------------------------------------------------

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  // Fallback for plain-HTTP deployments where the Clipboard API is unavailable.
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  return ok;
}

export function CopyField({ label, value, mono = true, large }: { label: string; value: string; mono?: boolean; large?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="mb-1 text-[10px] uppercase tracking-[0.16em] text-dim">{label}</div>
      <div className="flex items-stretch border border-line-strong bg-bg">
        <code className={cx('min-w-0 flex-1 select-all break-all px-2 py-1.5 text-accent', mono && 'font-mono', large ? 'text-lg tracking-[0.3em]' : 'text-xs')}>{value}</code>
        <button
          type="button"
          onClick={async () => {
            if (await copyText(value)) {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }
          }}
          className="flex items-center gap-1 border-l border-line-strong px-2.5 text-[10px] uppercase tracking-wider text-dim hover:text-accent"
          aria-label={`Copy ${label}`}
        >
          {copied ? <Check className="size-3.5 text-accent" /> : <Copy className="size-3.5" />}
          {copied ? 'copied' : 'copy'}
        </button>
      </div>
    </div>
  );
}

// --- Anonymous notice ------------------------------------------------------------

export function AnonymousNote({ className }: { className?: string }) {
  return (
    <aside className={cx('flex gap-2.5 border border-warn/40 bg-warn/5 px-3 py-2.5 text-xs leading-relaxed text-warn', className)} role="note">
      <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
      <p>
        Anonymous private uploads are automatically deleted within 24 hours. You can choose a shorter retention period,
        but you cannot extend it. Sign in before uploading to access the full retention and file-management options.
      </p>
    </aside>
  );
}
