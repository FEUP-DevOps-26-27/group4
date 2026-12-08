import { forwardRef, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';
import { AlertTriangle, Check, Copy, Eye, EyeOff, Inbox, Loader2, Lock, RefreshCw, ServerCrash, WifiOff, X } from 'lucide-react';
import { ApiError, describeError } from '../lib/api';
import { ROLE_INFO, type Role } from '../lib/routes';

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');
export { cx };

// ---------------- Button ----------------
type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dark';
const VARIANTS: Record<Variant, string> = {
  primary: 'bg-brand-600 text-white shadow-sm shadow-brand-900/20 hover:bg-brand-700 active:bg-brand-800',
  secondary: 'bg-white text-ink-800 ring-1 ring-inset ring-ink-200 shadow-sm hover:bg-ink-50 hover:ring-ink-300',
  ghost: 'text-ink-600 hover:bg-ink-100 hover:text-ink-900',
  danger: 'bg-rose-600 text-white hover:bg-rose-700',
  dark: 'bg-ink-900 text-white hover:bg-ink-800',
};

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  icon?: ReactNode;
}
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'primary', size = 'md', loading, icon, className, children, disabled, ...rest },
  ref,
) {
  const sizes = { sm: 'h-8 px-3 text-sm gap-1.5', md: 'h-10 px-4 text-sm gap-2', lg: 'h-12 px-5 text-base gap-2' };
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-lg font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-55',
        sizes[size], VARIANTS[variant], className,
      )}
      {...rest}
    >
      {loading ? <Loader2 className="size-4 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
});

// ---------------- Inputs ----------------
interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  trailing?: ReactNode;
}
export const Field = forwardRef<HTMLInputElement, FieldProps>(function Field({ label, hint, error, trailing, className, id, ...rest }, ref) {
  const autoId = useId();
  const fid = id ?? autoId;
  return (
    <div className={className}>
      <label htmlFor={fid} className="mb-1.5 block text-sm font-medium text-ink-700">
        {label}
      </label>
      <div className="relative">
        <input
          ref={ref}
          id={fid}
          aria-invalid={!!error}
          aria-describedby={error ? `${fid}-err` : hint ? `${fid}-hint` : undefined}
          className={cx(
            'block h-11 w-full rounded-lg bg-white px-3.5 text-sm text-ink-900 shadow-sm ring-1 ring-inset placeholder:text-ink-400 focus:outline-none focus:ring-2 disabled:bg-ink-50 disabled:text-ink-500',
            error ? 'ring-rose-300 focus:ring-rose-500' : 'ring-ink-200 focus:ring-brand-500',
            trailing ? 'pr-11' : '',
          )}
          {...rest}
        />
        {trailing && <div className="absolute inset-y-0 right-0 flex items-center pr-1.5">{trailing}</div>}
      </div>
      {error ? (
        <p id={`${fid}-err`} className="mt-1.5 text-sm text-rose-600">{error}</p>
      ) : hint ? (
        <div id={`${fid}-hint`} className="mt-1.5 text-xs text-ink-500">{hint}</div>
      ) : null}
    </div>
  );
});

export const PasswordField = forwardRef<HTMLInputElement, Omit<FieldProps, 'type' | 'trailing'>>(function PasswordField(props, ref) {
  const [show, setShow] = useState(false);
  return (
    <Field
      ref={ref}
      type={show ? 'text' : 'password'}
      trailing={
        <button type="button" onClick={() => setShow((s) => !s)} className="rounded-md p-2 text-ink-400 hover:text-ink-700" aria-label={show ? 'Hide password' : 'Show password'}>
          {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </button>
      }
      {...props}
    />
  );
});

export function Select({ label, children, className, ...rest }: { label?: string } & SelectHTMLAttributes<HTMLSelectElement>) {
  const id = useId();
  return (
    <div className={className}>
      {label && <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-ink-700">{label}</label>}
      <select id={id} className="block h-10 w-full rounded-lg bg-white px-3 text-sm text-ink-900 shadow-sm ring-1 ring-inset ring-ink-200 focus:outline-none focus:ring-2 focus:ring-brand-500" {...rest}>
        {children}
      </select>
    </div>
  );
}

// ---------------- Layout ----------------
export function Card({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cx('rounded-2xl border border-ink-100 bg-white shadow-sm shadow-ink-900/[0.03]', className)} {...rest}>
      {children}
    </div>
  );
}

export function PageHeader({ eyebrow, title, description, actions }: { eyebrow?: string; title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        {eyebrow && <p className="mb-1 text-xs font-semibold uppercase tracking-[0.14em] text-brand-600">{eyebrow}</p>}
        <h1 className="text-2xl font-bold tracking-tight text-ink-900 sm:text-[28px]">{title}</h1>
        {description && <p className="mt-1.5 max-w-2xl text-[15px] text-ink-500">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

// ---------------- Badges ----------------
export function Badge({ children, tone = 'bg-ink-50 text-ink-700 ring-ink-200', className }: { children: ReactNode; tone?: string; className?: string }) {
  return <span className={cx('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset', tone, className)}>{children}</span>;
}

export function RoleBadge({ role }: { role: string }) {
  const info = ROLE_INFO[role as Role];
  return <Badge tone={info?.tone}>{info?.label ?? role}</Badge>;
}

const STATUS_TONES: [RegExp, string][] = [
  [/^(paid|succeeded|confirmed|valid|active|on_sale|published|ok|completed)$/i, 'bg-emerald-50 text-emerald-700 ring-emerald-200'],
  [/^(pending|due|draft|processing|maintenance|reserved|low)$/i, 'bg-amber-50 text-amber-800 ring-amber-200'],
  [/^(cancel+ed|failed|refunded|sold_out|expired|void|overdue|disabled|rejected)$/i, 'bg-rose-50 text-rose-700 ring-rose-200'],
];
export function StatusBadge({ value }: { value: string }) {
  const tone = STATUS_TONES.find(([re]) => re.test(value))?.[1];
  return <Badge tone={tone}>{value.replace(/_/g, ' ')}</Badge>;
}

export function HttpStatus({ status }: { status: number }) {
  const tone =
    status === 0 ? 'bg-ink-100 text-ink-700 ring-ink-200'
    : status < 300 ? 'bg-emerald-50 text-emerald-700 ring-emerald-200'
    : status < 400 ? 'bg-sky-50 text-sky-700 ring-sky-200'
    : status < 500 ? 'bg-amber-50 text-amber-800 ring-amber-200'
    : 'bg-rose-50 text-rose-700 ring-rose-200';
  return <Badge tone={cx(tone, 'font-mono')}>{status === 0 ? 'ERR' : status}</Badge>;
}

// ---------------- Feedback ----------------
export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cx('size-5 animate-spin text-ink-400', className)} aria-label="Loading" />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx('animate-pulse rounded-lg bg-ink-100', className)} />;
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
      <div className="mb-4 grid size-12 place-items-center rounded-2xl bg-ink-50 text-ink-400 ring-1 ring-ink-100">{icon ?? <Inbox className="size-6" />}</div>
      <h3 className="text-base font-semibold text-ink-900">{title}</h3>
      {children && <div className="mt-1 max-w-sm text-sm text-ink-500">{children}</div>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, owner, onRetry, compact }: { error: unknown; owner?: string; onRetry?: () => void; compact?: boolean }) {
  const { title, detail } = describeError(error, owner);
  const status = error instanceof ApiError ? error.status : undefined;
  const Icon = status === 0 ? WifiOff : status === 401 || status === 403 ? Lock : status && status >= 500 ? ServerCrash : AlertTriangle;
  if (compact) {
    return (
      <div role="alert" className="flex items-start gap-3 rounded-xl bg-rose-50 p-3.5 text-sm ring-1 ring-rose-100">
        <Icon className="mt-0.5 size-4 shrink-0 text-rose-500" />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-rose-900">{title}</p>
          {detail && <p className="text-rose-800/80">{detail}</p>}
        </div>
        {onRetry && <button onClick={onRetry} className="text-sm font-semibold text-rose-700 hover:underline">Retry</button>}
      </div>
    );
  }
  return (
    <EmptyState
      icon={<Icon className="size-6 text-rose-500" />}
      title={title}
      action={onRetry && <Button variant="secondary" size="sm" icon={<RefreshCw className="size-4" />} onClick={onRetry}>Try again</Button>}
    >
      {detail}
      {status !== undefined && status !== 0 && <span className="mt-2 block font-mono text-xs text-ink-400">HTTP {status}</span>}
    </EmptyState>
  );
}

export function Callout({ tone = 'info', icon, title, children, action }: { tone?: 'info' | 'warn' | 'brand'; icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  const tones = {
    info: 'bg-sky-50 ring-sky-100 text-sky-900',
    warn: 'bg-amber-50 ring-amber-200 text-amber-900',
    brand: 'bg-brand-50 ring-brand-100 text-brand-900',
  };
  return (
    <div className={cx('flex flex-col gap-3 rounded-xl p-4 ring-1 sm:flex-row sm:items-center', tones[tone])}>
      {icon && <div className="shrink-0">{icon}</div>}
      <div className="min-w-0 flex-1 text-sm">
        <p className="font-semibold">{title}</p>
        {children && <div className="mt-0.5 opacity-85">{children}</div>}
      </div>
      {action}
    </div>
  );
}

// ---------------- Utilities ----------------
export function CopyButton({ value, label = 'Copy', className }: { value: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(value).catch(() => {});
        setDone(true);
        setTimeout(() => setDone(false), 1400);
      }}
      className={cx('inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-ink-500 hover:bg-ink-100 hover:text-ink-800', className)}
      aria-label={label}
    >
      {done ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
      {done ? 'Copied' : label}
    </button>
  );
}

export function JsonView({ value, className }: { value: unknown; className?: string }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const html = (text ?? 'null')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/("(\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g, (m) => {
      let c = 'text-amber-300';
      if (/^"/.test(m)) c = /:$/.test(m) ? 'text-sky-300' : 'text-emerald-300';
      else if (/true|false/.test(m)) c = 'text-violet-300';
      else if (/null/.test(m)) c = 'text-ink-400';
      return `<span class="${c}">${m}</span>`;
    });
  return (
    <pre
      className={cx('overflow-auto rounded-xl bg-ink-950 p-4 font-mono text-[12.5px] leading-relaxed text-ink-100', className)}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export function Drawer({ open, onClose, title, subtitle, children, footer }: { open: boolean; onClose: () => void; title: ReactNode; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
      prev?.focus();
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50">
      <div className="fade-in absolute inset-0 bg-ink-950/40 backdrop-blur-[2px]" onClick={onClose} />
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        className="slide-in absolute inset-y-0 right-0 flex w-full max-w-lg flex-col bg-white shadow-2xl focus:outline-none"
      >
        <div className="flex items-start justify-between gap-4 border-b border-ink-100 px-6 py-5">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-ink-900">{title}</h2>
            {subtitle && <div className="mt-0.5 text-sm text-ink-500">{subtitle}</div>}
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-ink-400 hover:bg-ink-100 hover:text-ink-700" aria-label="Close">
            <X className="size-5" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-6 py-5">{children}</div>
        {footer && <div className="border-t border-ink-100 bg-ink-25 px-6 py-4">{footer}</div>}
      </div>
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: { value: T; label: ReactNode }[] }) {
  return (
    <div role="tablist" className="inline-flex rounded-xl bg-ink-100/70 p-1">
      {items.map((it) => (
        <button
          key={it.value}
          role="tab"
          aria-selected={value === it.value}
          onClick={() => onChange(it.value)}
          className={cx(
            'rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors',
            value === it.value ? 'bg-white text-ink-900 shadow-sm' : 'text-ink-500 hover:text-ink-800',
          )}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}
