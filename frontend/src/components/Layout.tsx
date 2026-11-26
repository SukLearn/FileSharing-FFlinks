import { LogIn, LogOut, ShieldCheck, UserPlus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useAuthActions, useConfig, useMe } from '../api/hooks';
import { formatBytes, percent } from '../lib/format';
import { useToast } from './overlay';
import { Badge, Button, buttonClass, cx } from './ui';

function NavItem({ to, label }: { to: string; label: string }) {
  return (
    <NavLink
      to={to}
      end={to === '/'}
      className={({ isActive }) =>
        cx(
          'border-b-2 px-2.5 py-2 text-xs tracking-wide transition-colors',
          isActive ? 'border-accent text-accent' : 'border-transparent text-dim hover:text-fg',
        )
      }
    >
      {label}
    </NavLink>
  );
}

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);
  return <span>{now.toISOString().slice(0, 16).replace('T', ' ')}Z</span>;
}

export function Layout() {
  const { data: me } = useMe();
  const config = useConfig();
  const { logout } = useAuthActions();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const user = me?.user ?? null;
  const storage = config.data?.storage;
  const online = !config.isError;
  const redirect = encodeURIComponent(location.pathname + location.search);

  return (
    <div className="bg-console flex min-h-dvh flex-col">
      <header className="sticky top-0 z-40 border-b border-line bg-bg/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-1 px-4">
          <Link to="/" className="flex items-baseline gap-2 py-2.5" aria-label="FFlinks home">
            <span className="text-lg font-bold tracking-[0.2em] text-fg">
              <span className="text-accent">▌</span>FFLINKS<span className="cursor-blink text-accent" />
            </span>
            <span className="hidden text-[10px] uppercase tracking-[0.2em] text-mute sm:inline">encrypted file relay</span>
          </Link>
          <nav className="order-3 flex w-full gap-1 overflow-x-auto sm:order-none sm:w-auto" aria-label="Main">
            <NavItem to="/" label="~/files" />
            {user ? <NavItem to="/dashboard" label="~/dashboard" /> : null}
            {user?.role === 'ADMIN' ? <NavItem to="/admin" label="~/admin" /> : null}
          </nav>
          <div className="ml-auto flex items-center gap-2 py-2">
            {user ? (
              <>
                <span className="hidden text-xs text-dim md:inline">
                  <span className="text-accent">{user.username}</span>@fflinks
                </span>
                {user.role === 'ADMIN' ? (
                  <Badge tone="warn" icon={ShieldCheck}>
                    admin
                  </Badge>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  icon={LogOut}
                  busy={logout.isPending}
                  onClick={() =>
                    logout.mutate(undefined, {
                      onSuccess: () => {
                        toast('Signed out');
                        void navigate('/');
                      },
                    })
                  }
                >
                  logout
                </Button>
              </>
            ) : (
              <>
                <Link to={`/login?redirect=${redirect}`} className={buttonClass('ghost', 'sm')}>
                  <LogIn className="size-3.5" aria-hidden /> sign in
                </Link>
                {config.data?.registrationEnabled !== false ? (
                  <Link to="/register" className={buttonClass('primary', 'sm')}>
                    <UserPlus className="size-3.5" aria-hidden /> register
                  </Link>
                ) : null}
              </>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5">
        <Outlet />
      </main>

      <footer className="sticky bottom-0 z-30 border-t border-line bg-bg/95 text-[11px] text-dim backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-5 gap-y-1 px-4 py-1.5">
          <span className={online ? 'text-accent' : 'text-danger'}>● {online ? 'ONLINE' : 'OFFLINE'}</span>
          {storage ? (
            <span className="flex items-center gap-2">
              STORAGE
              <span className="inline-block h-2 w-24 border border-line-strong bg-bg align-middle">
                <span
                  className="blocks block h-full bg-accent"
                  style={{ width: `${percent(storage.usedBytes + storage.reservedBytes, storage.quotaBytes)}%` }}
                />
              </span>
              <span className="text-fg">
                {formatBytes(storage.usedBytes + storage.reservedBytes)}/{formatBytes(storage.quotaBytes, 0)}
              </span>
            </span>
          ) : null}
          <span className="hidden sm:inline">AES-256-GCM AT REST</span>
          <span className="hidden md:inline">{user ? `SESSION ${user.username.toUpperCase()}` : 'SESSION ANONYMOUS'}</span>
          <span className="ml-auto text-mute">
            <Clock />
          </span>
        </div>
      </footer>
    </div>
  );
}
