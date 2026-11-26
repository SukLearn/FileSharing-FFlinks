import {
  AlertTriangle,
  Archive,
  File,
  FileCode2,
  FileImage,
  FileMusic,
  FileText,
  FileVideo,
  Globe,
  Loader2,
  Lock,
  ShieldAlert,
  type LucideIcon,
} from 'lucide-react';
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react';
import type { Category, FileStatus, Visibility } from '../api/types';
import { formatBytes, percent } from '../lib/format';

export const cx = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(' ');

// --- Buttons ---------------------------------------------------------------

type Variant = 'primary' | 'ghost' | 'danger' | 'subtle';
type Size = 'xs' | 'sm' | 'md';

export function buttonClass(variant: Variant = 'ghost', size: Size = 'md', className?: string) {
  return cx(
    'inline-flex select-none items-center justify-center gap-2 border uppercase tracking-wider whitespace-nowrap transition-colors',
    'disabled:cursor-not-allowed disabled:opacity-40',
    size === 'xs' && 'h-6 px-2 text-[10px]',
    size === 'sm' && 'h-7 px-2.5 text-[11px]',
    size === 'md' && 'h-9 px-3.5 text-xs',
    variant === 'primary' &&
      'border-accent bg-accent font-bold text-bg hover:border-accent-strong hover:bg-accent-strong disabled:hover:bg-accent',
    variant === 'ghost' && 'border-line-strong bg-transparent text-fg hover:border-accent hover:text-accent',
    variant === 'danger' && 'border-danger/60 bg-transparent text-danger hover:bg-danger hover:text-bg',
    variant === 'subtle' && 'border-transparent bg-transparent text-dim hover:text-accent',
    className,
  );
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  icon?: LucideIcon;
  busy?: boolean;
}

export function Button({ variant, size, icon: Icon, busy, className, children, disabled, type, ...rest }: ButtonProps) {
  return (
    <button type={type ?? 'button'} className={buttonClass(variant, size, className)} disabled={disabled || busy} {...rest}>
      {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : Icon ? <Icon className="size-3.5" aria-hidden /> : null}
      {children}
    </button>
  );
}

interface LinkButtonProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  variant?: Variant;
  size?: Size;
  icon?: LucideIcon;
}

export function LinkButton({ variant, size, icon: Icon, className, children, ...rest }: LinkButtonProps) {
  return (
    <a className={buttonClass(variant, size, className)} {...rest}>
      {Icon ? <Icon className="size-3.5" aria-hidden /> : null}
      {children}
    </a>
  );
}

// --- Layout primitives ------------------------------------------------------

export function Panel({
  title,
  right,
  children,
  className,
  bodyClassName,
}: {
  title: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={cx('border border-line bg-panel', className)}>
      <header className="flex min-h-9 flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-1.5">
        <h2 className="flex items-center gap-2 text-[11px] uppercase tracking-[0.18em] text-dim">
          <span className="text-accent" aria-hidden>
            ▍
          </span>
          {title}
        </h2>
        {right ? <div className="flex flex-wrap items-center gap-2">{right}</div> : null}
      </header>
      <div className={bodyClassName ?? 'p-3'}>{children}</div>
    </section>
  );
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
  size = 'sm',
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode; title?: string; disabled?: boolean }[];
  label: string;
  size?: 'xs' | 'sm';
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap border border-line-strong">
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={o.title}
            disabled={o.disabled}
            onClick={() => onChange(o.value)}
            className={cx(
              'border-r border-line-strong uppercase tracking-wider last:border-r-0 transition-colors disabled:opacity-35',
              size === 'xs' ? 'h-6 px-2 text-[10px]' : 'h-8 px-3 text-[11px]',
              active ? 'bg-accent/15 text-accent' : 'text-dim hover:bg-raised hover:text-fg',
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  description,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="group flex w-full items-start justify-between gap-4 text-left disabled:opacity-40"
    >
      <span>
        <span className="block text-sm text-fg">{label}</span>
        {description ? <span className="block text-xs text-dim">{description}</span> : null}
      </span>
      <span
        className={cx(
          'mt-0.5 inline-flex h-6 w-14 shrink-0 items-center border px-0.5 text-[10px] font-bold transition-colors',
          checked ? 'justify-end border-accent bg-accent/15 text-accent' : 'justify-start border-line-strong text-mute',
        )}
      >
        <span className={cx('flex h-4 w-6 items-center justify-center', checked ? 'bg-accent text-bg' : 'bg-line-strong text-dim')}>
          {checked ? 'ON' : 'OFF'}
        </span>
      </span>
    </button>
  );
}

export function Badge({ tone = 'dim', children, icon: Icon }: { tone?: 'dim' | 'accent' | 'info' | 'warn' | 'danger' | 'private'; children: ReactNode; icon?: LucideIcon }) {
  const tones = {
    dim: 'border-line-strong text-dim',
    accent: 'border-accent/50 text-accent',
    info: 'border-info/50 text-info',
    warn: 'border-warn/50 text-warn',
    danger: 'border-danger/50 text-danger',
    private: 'border-private/50 text-private',
  };
  return (
    <span className={cx('inline-flex items-center gap-1 border px-1.5 py-px text-[10px] uppercase tracking-wider', tones[tone])}>
      {Icon ? <Icon className="size-3" aria-hidden /> : null}
      {children}
    </span>
  );
}

export function VisibilityBadge({ visibility }: { visibility: Visibility }) {
  return visibility === 'PUBLIC' ? (
    <Badge tone="info" icon={Globe}>
      public
    </Badge>
  ) : (
    <Badge tone="private" icon={Lock}>
      private
    </Badge>
  );
}

export function StatusBadge({ status }: { status: FileStatus }) {
  switch (status) {
    case 'AVAILABLE':
      return <Badge tone="accent">available</Badge>;
    case 'PENDING_SCAN':
      return <Badge tone="warn">scanning</Badge>;
    case 'QUARANTINED':
      return (
        <Badge tone="danger" icon={ShieldAlert}>
          quarantined
        </Badge>
      );
    case 'EXPIRED':
      return <Badge tone="dim">expired</Badge>;
    case 'DELETED':
      return <Badge tone="dim">deleted</Badge>;
  }
}

const CATEGORY_ICON: Record<Category, LucideIcon> = {
  image: FileImage,
  video: FileVideo,
  audio: FileMusic,
  document: FileText,
  archive: Archive,
  text: FileCode2,
  executable: AlertTriangle,
  other: File,
};
const CATEGORY_COLOR: Record<Category, string> = {
  image: 'text-info',
  video: 'text-private',
  audio: 'text-warn',
  document: 'text-fg',
  archive: 'text-accent',
  text: 'text-dim',
  executable: 'text-danger',
  other: 'text-dim',
};

export function FileIcon({ category, className }: { category: Category; className?: string }) {
  const Icon = CATEGORY_ICON[category] ?? File;
  return <Icon className={cx('size-4 shrink-0', CATEGORY_COLOR[category], className)} aria-label={category} />;
}

// --- Meters ------------------------------------------------------------------

export function Meter({
  total,
  used,
  reserved = 0,
  label,
  compact,
}: {
  total: number;
  used: number;
  reserved?: number;
  label?: string;
  compact?: boolean;
}) {
  const usedPct = percent(used, total);
  const resPct = percent(reserved, total);
  const freePct = Math.max(0, 100 - usedPct - resPct);
  const tone = usedPct + resPct > 90 ? 'bg-danger' : usedPct + resPct > 75 ? 'bg-warn' : 'bg-accent';
  return (
    <div>
      {label ? (
        <div className="mb-1 flex items-baseline justify-between text-xs">
          <span className="uppercase tracking-wider text-dim">{label}</span>
          <span className="text-fg">
            {formatBytes(used + reserved)} <span className="text-mute">/</span> {formatBytes(total)}
          </span>
        </div>
      ) : null}
      <div
        className={cx('relative flex w-full overflow-hidden border border-line-strong bg-bg', compact ? 'h-2.5' : 'h-4')}
        role="meter"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={used + reserved}
        aria-label={label ?? 'storage'}
      >
        <div className={cx('blocks h-full', tone)} style={{ width: `${usedPct}%` }} />
        <div className="stripes h-full" style={{ width: `${resPct}%` }} />
        <div className="h-full" style={{ width: `${freePct}%` }} />
      </div>
      {!compact ? (
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-dim">
          <span>
            <span className="text-accent">■</span> used {formatBytes(used)}
          </span>
          {reserved > 0 ? (
            <span>
              <span className="text-warn">■</span> in transit {formatBytes(reserved)}
            </span>
          ) : null}
          <span>
            <span className="text-mute">■</span> free {formatBytes(Math.max(0, total - used - reserved))}
          </span>
          <span className="ml-auto">{(usedPct + resPct).toFixed(1)}%</span>
        </div>
      ) : null}
    </div>
  );
}

export function ProgressBar({ value, tone = 'accent' }: { value: number; tone?: 'accent' | 'warn' | 'danger' | 'dim' }) {
  const colors = { accent: 'bg-accent', warn: 'bg-warn', danger: 'bg-danger', dim: 'bg-mute' };
  return (
    <div className="h-2 w-full border border-line-strong bg-bg" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)}>
      <div className={cx('blocks h-full transition-[width] duration-200', colors[tone])} style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
    </div>
  );
}

// --- Misc ---------------------------------------------------------------------

export function KeyValue({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[minmax(7rem,max-content)_1fr] gap-x-4 gap-y-1.5 text-sm">
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-xs uppercase tracking-wider text-dim">{k}</dt>
          <dd className="min-w-0 break-words text-fg">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'accent' | 'warn' | 'danger' }) {
  return (
    <div className="border border-line bg-raised/40 px-3 py-2">
      <div className="text-[10px] uppercase tracking-[0.16em] text-dim">{label}</div>
      <div className={cx('mt-0.5 text-xl', tone === 'warn' ? 'text-warn' : tone === 'danger' ? 'text-danger' : tone === 'accent' ? 'text-accent' : 'text-fg')}>
        {value}
      </div>
      {hint ? <div className="text-[11px] text-mute">{hint}</div> : null}
    </div>
  );
}

export function Spinner({ label = 'loading' }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 p-4 text-xs uppercase tracking-wider text-dim" role="status">
      <Loader2 className="size-4 animate-spin text-accent" aria-hidden />
      {label}…
    </div>
  );
}

export function ErrorBox({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="flex items-start gap-2 border border-danger/50 bg-danger/5 px-3 py-2 text-sm text-danger">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div>{children}</div>
    </div>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <div className="px-3 py-8 text-center text-xs uppercase tracking-wider text-mute">{children}</div>;
}

export function Pagination({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages <= 1) return null;
  return (
    <nav className="flex items-center justify-between gap-2 border-t border-line px-3 py-2 text-xs text-dim" aria-label="pagination">
      <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        ◀ prev
      </Button>
      <span>
        page <span className="text-fg">{page}</span> / {pages} <span className="text-mute">· {total} items</span>
      </span>
      <Button size="sm" variant="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        next ▶
      </Button>
    </nav>
  );
}

/**
 * Graphical picker for byte limits: preset chips plus step buttons, so no
 * free-text number entry is needed.
 */
export function PresetPicker<T extends number | null>({
  value,
  presets,
  onChange,
  format,
  label,
}: {
  value: T;
  presets: T[];
  onChange: (v: T) => void;
  format: (v: T) => string;
  label: string;
}) {
  const idx = presets.findIndex((p) => p === value);
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={label}>
      <Button size="sm" variant="ghost" aria-label={`decrease ${label}`} disabled={idx <= 0} onClick={() => onChange(presets[Math.max(0, idx - 1)])}>
        −
      </Button>
      <span className="min-w-24 border border-line-strong bg-bg px-2 py-1 text-center text-sm text-accent">{format(value)}</span>
      <Button
        size="sm"
        variant="ghost"
        aria-label={`increase ${label}`}
        disabled={idx === -1 ? false : idx >= presets.length - 1}
        onClick={() => onChange(presets[Math.min(presets.length - 1, idx + 1)])}
      >
        +
      </Button>
      <div className="flex flex-wrap gap-1">
        {presets.map((p) => (
          <button
            key={String(p)}
            type="button"
            onClick={() => onChange(p)}
            className={cx(
              'h-6 border px-1.5 text-[10px] uppercase tracking-wider transition-colors',
              p === value ? 'border-accent text-accent' : 'border-line text-mute hover:border-line-strong hover:text-fg',
            )}
          >
            {format(p)}
          </button>
        ))}
      </div>
    </div>
  );
}
