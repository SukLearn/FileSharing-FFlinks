import { LogIn, UserPlus } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { errorMessage } from '../api/client';
import { useAuthActions, useConfig, useMe } from '../api/hooks';
import { Button, ErrorBox, Panel } from '../components/ui';

/** Only same-site relative paths are accepted as redirect targets. */
function safeRedirect(raw: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  return raw;
}

export function Field({
  id,
  label,
  type = 'text',
  value,
  onChange,
  autoComplete,
  hint,
  minLength,
  maxLength,
}: {
  id: string;
  label: string;
  type?: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: string;
  hint?: ReactNode;
  minLength?: number;
  maxLength?: number;
}) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-[10px] uppercase tracking-[0.16em] text-dim">
        {label}
      </label>
      <input
        id={id}
        type={type}
        value={value}
        required
        minLength={minLength}
        maxLength={maxLength}
        autoComplete={autoComplete}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        className="h-10 w-full border border-line-strong bg-bg px-2.5 text-sm text-fg focus:border-accent focus:outline-none"
      />
      {hint ? <p className="mt-1 text-[11px] text-mute">{hint}</p> : null}
    </div>
  );
}

function AuthFrame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mx-auto max-w-md pt-6">
      <Panel title={title}>{children}</Panel>
    </div>
  );
}

export function LoginPage() {
  const [params] = useSearchParams();
  const redirect = safeRedirect(params.get('redirect'));
  const { data: me } = useMe();
  const { login } = useAuthActions();
  const navigate = useNavigate();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');

  if (me?.user) return <Navigate to={redirect} replace />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate({ identifier, password }, { onSuccess: () => void navigate(redirect, { replace: true }) });
  };

  return (
    <AuthFrame title="sign in">
      <form onSubmit={submit} className="space-y-3">
        <Field id="identifier" label="username or email" value={identifier} onChange={setIdentifier} autoComplete="username" maxLength={254} />
        <Field id="password" label="password" type="password" value={password} onChange={setPassword} autoComplete="current-password" maxLength={128} />
        {login.error ? <ErrorBox>{errorMessage(login.error)}</ErrorBox> : null}
        <Button type="submit" variant="primary" icon={LogIn} busy={login.isPending} className="w-full">
          sign in
        </Button>
        <p className="text-center text-xs text-dim">
          no account?{' '}
          <Link to="/register" className="text-accent hover:underline">
            register
          </Link>
        </p>
      </form>
    </AuthFrame>
  );
}

export function RegisterPage() {
  const { data: me } = useMe();
  const { data: config } = useConfig();
  const { register } = useAuthActions();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  if (me?.user) return <Navigate to="/dashboard" replace />;
  if (config && !config.registrationEnabled) {
    return (
      <AuthFrame title="register">
        <ErrorBox>Registration is currently disabled by the administrator.</ErrorBox>
      </AuthFrame>
    );
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) {
      setLocalError('Passwords do not match.');
      return;
    }
    setLocalError(null);
    register.mutate({ username, email, password }, { onSuccess: () => void navigate('/dashboard', { replace: true }) });
  };

  return (
    <AuthFrame title="create account">
      <form onSubmit={submit} className="space-y-3">
        <Field id="username" label="username" value={username} onChange={setUsername} autoComplete="username" minLength={3} maxLength={32} hint="3-32 characters: letters, digits, . _ -  (shown publicly as uploader)" />
        <Field id="email" label="email" type="email" value={email} onChange={setEmail} autoComplete="email" maxLength={254} hint="never shown to other users" />
        <Field id="new-password" label="password" type="password" value={password} onChange={setPassword} autoComplete="new-password" minLength={10} maxLength={128} hint="at least 10 characters; a passphrase works well" />
        <Field id="confirm-password" label="confirm password" type="password" value={confirm} onChange={setConfirm} autoComplete="new-password" minLength={10} maxLength={128} />
        {localError ? <ErrorBox>{localError}</ErrorBox> : null}
        {register.error ? <ErrorBox>{errorMessage(register.error)}</ErrorBox> : null}
        <Button type="submit" variant="primary" icon={UserPlus} busy={register.isPending} className="w-full">
          create account
        </Button>
        <p className="text-center text-xs text-dim">
          already registered?{' '}
          <Link to="/login" className="text-accent hover:underline">
            sign in
          </Link>
        </p>
      </form>
    </AuthFrame>
  );
}
