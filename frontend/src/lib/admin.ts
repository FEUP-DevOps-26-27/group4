/** Types and labels for the admin routes of the Users service (users-service/src/app.js, /admin/*). */
import type { User } from './auth';

export interface AdminUser extends User {
  disabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface UserPage {
  items: AdminUser[];
  total: number;
  limit: number;
  offset: number;
}

export interface AuditEntry {
  id: number;
  at: string;
  action: string;
  actor_id: string | null;
  actor_email: string | null;
  target_id: string | null;
  target_email: string | null;
  ip: string | null;
  details: Record<string, unknown>;
}

export interface AuditPage {
  items: AuditEntry[];
  next_before: number | null;
}

export interface AdminStats {
  users: { total: number; active: number; disabled: number; new_24h: number; new_7d: number };
  roles: { client: number; promoter: number; 'venue-manager': number; admin: number };
  sign_ins_24h: { succeeded: number; failed: number };
}

export type AuditCategory = 'admin' | 'auth' | 'account' | 'system' | 'log';

export const ACTION_INFO: Record<string, { label: string; tone: 'neutral' | 'good' | 'warn' | 'bad' }> = {
  'auth.register': { label: 'Signed up', tone: 'good' },
  'auth.login': { label: 'Signed in', tone: 'neutral' },
  'auth.login_failed': { label: 'Failed sign-in', tone: 'bad' },
  'account.updated': { label: 'Profile changed', tone: 'neutral' },
  'admin.roles_changed': { label: 'Roles changed', tone: 'warn' },
  'admin.account_disabled': { label: 'Account suspended', tone: 'bad' },
  'admin.account_enabled': { label: 'Account reactivated', tone: 'good' },
  'system.roles_granted': { label: 'Roles set from AWS', tone: 'warn' },
  // Records from the broker's system.logs, stored by the Users service.
  'log.warn': { label: 'Warning', tone: 'warn' },
  'log.error': { label: 'Error', tone: 'bad' },
};

export const FAILURE_REASONS: Record<string, string> = {
  unknown_email: 'no account with this email',
  bad_password: 'wrong password',
  account_disabled: 'account is suspended',
};

/** For a log record (log.*): the group and service that sent it, e.g. "g4 gateway". */
export function logSource(e: AuditEntry): string | null {
  const d = e.details ?? {};
  const s = [d.group, d.service].filter((v) => typeof v === 'string' && v).join(' ');
  return s || null;
}

/** One-line explanation of an audit entry's details. */
export function describeDetails(e: AuditEntry): string | null {
  const d = e.details ?? {};
  const list = (v: unknown) => (Array.isArray(v) ? v.join(', ') : '');
  if (e.action === 'auth.login_failed') return FAILURE_REASONS[String(d.reason)] ?? null;
  if (e.action.startsWith('log.')) {
    // e.g. "GET /venues/42 → 401 · Unauthorized · correlation 3f1c…" (the sending service is in logSource)
    const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
    const request = [text(d.method), text(d.path)].filter(Boolean).join(' ');
    const parts = [
      request && (typeof d.status === 'number' ? `${request} → ${d.status}` : request),
      text(d.error) ?? text(d.message),
      text(d.correlationId) && `correlation ${d.correlationId}`,
    ];
    return parts.filter(Boolean).join(' · ') || null;
  }
  if (e.action === 'admin.roles_changed' || e.action === 'system.roles_granted') {
    const extra = d.reenabled ? ' (and reactivated)' : '';
    return `${list(d.before)} → ${list(d.after)}${extra}`;
  }
  if (e.action === 'admin.account_disabled' || e.action === 'admin.account_enabled') {
    return typeof d.reason === 'string' && d.reason ? `Reason: ${d.reason}` : null;
  }
  if (e.action === 'account.updated') {
    const parts: string[] = [];
    for (const k of ['name', 'email'] as const) {
      const c = d[k] as { before?: string; after?: string } | undefined;
      if (c) parts.push(`${k}: ${c.before} → ${c.after}`);
    }
    return parts.join('; ') || null;
  }
  return null;
}
