import type { LucideIcon } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { cx } from './ui';

export interface TabDef<T extends string> {
  value: T;
  label: string;
  icon?: LucideIcon;
}

/** Tab strip whose state lives in the URL (?tab=...) so views are linkable. */
export function useTab<T extends string>(tabs: TabDef<T>[], fallback: T): [T, (t: T) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const current = (tabs.find((t) => t.value === raw)?.value ?? fallback) as T;
  const set = (t: T) => {
    const next = new URLSearchParams();
    next.set('tab', t);
    setParams(next, { replace: false });
  };
  return [current, set];
}

export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: TabDef<T>[]; value: T; onChange: (t: T) => void; label: string }) {
  return (
    <div role="tablist" aria-label={label} className="flex gap-1 overflow-x-auto border-b border-line scrollbar-thin">
      {tabs.map(({ value: v, label: l, icon: Icon }) => {
        const active = v === value;
        return (
          <button
            key={v}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(v)}
            className={cx(
              '-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-xs uppercase tracking-wider transition-colors',
              active ? 'border-accent text-accent' : 'border-transparent text-dim hover:text-fg',
            )}
          >
            {Icon ? <Icon className="size-3.5" aria-hidden /> : null}
            {l}
          </button>
        );
      })}
    </div>
  );
}
