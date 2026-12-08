import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, configureApi } from './api';
import { decodeJwt, msUntilExpiry, rolesFromClaims, type TokenClaims } from './jwt';
import { useToast } from './toast';

export interface User {
  user_id: string;
  name: string;
  email: string;
  roles: string[];
}

interface AuthState {
  status: 'loading' | 'authenticated' | 'guest';
  token: string | null;
  claims: TokenClaims | null;
  /** Roles in the token: these are what the gateway forwards to services. */
  roles: string[];
  user: User | null;
  /** True when an admin changed this account's roles after the token was issued. */
  rolesStale: boolean;
  hasRole: (...r: string[]) => boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<void>;
  logout: (reason?: string) => void;
  refreshProfile: () => Promise<void>;
  updateProfile: (patch: { name?: string; email?: string }) => Promise<User>;
}

const AuthCtx = createContext<AuthState | null>(null);
const STORAGE_KEY = 'dcn-token';

export function useAuth() {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error('useAuth outside AuthProvider');
  return ctx;
}

function readStoredToken(): string | null {
  const t = localStorage.getItem(STORAGE_KEY);
  if (!t) return null;
  const d = decodeJwt(t);
  if (!d || msUntilExpiry(d.claims) <= 0) {
    localStorage.removeItem(STORAGE_KEY);
    return null;
  }
  return t;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const [token, setToken] = useState<string | null>(readStoredToken);
  const [user, setUser] = useState<User | null>(null);
  const [loadingProfile, setLoadingProfile] = useState<boolean>(!!token);
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const claims = useMemo(() => (token ? decodeJwt(token)?.claims ?? null : null), [token]);
  const roles = useMemo(() => rolesFromClaims(claims), [claims]);

  const logout = useCallback(
    (reason?: string) => {
      if (!tokenRef.current) return;
      tokenRef.current = null;
      localStorage.removeItem(STORAGE_KEY);
      setToken(null);
      setUser(null);
      if (reason) toast({ tone: 'info', title: 'Signed out', detail: reason });
    },
    [toast],
  );

  // Wire the API client during render, not in an effect: child effects (page data fetches) run before
  // this provider's effects, so an effect here would let the first requests go out without the token.
  const logoutRef = useRef(logout);
  logoutRef.current = logout;
  configureApi({
    getToken: () => tokenRef.current,
    onUnauthorized: () => logoutRef.current('Your session expired or was rejected. Please sign in again.'),
  });

  const fetchProfile = useCallback(async (t: string) => {
    const sub = decodeJwt(t)?.claims.sub;
    if (!sub) return;
    const u = await api<User>('GET', `/users/${encodeURIComponent(sub)}`);
    if (tokenRef.current === t) setUser(u);
  }, []);

  // Load the profile for a restored session.
  useEffect(() => {
    if (!token || user) {
      setLoadingProfile(false);
      return;
    }
    setLoadingProfile(true);
    fetchProfile(token)
      .catch(() => {
        /* 401 already signs out; other errors leave the session usable with token data only */
      })
      .finally(() => setLoadingProfile(false));
  }, [token, user, fetchProfile]);

  // Sign out exactly when the token expires.
  useEffect(() => {
    if (!claims) return;
    const ms = msUntilExpiry(claims);
    if (!isFinite(ms)) return;
    const id = setTimeout(() => logout('Your 1-hour session ended. Sign in again to continue.'), Math.max(0, Math.min(ms, 2 ** 31 - 1)));
    return () => clearTimeout(id);
  }, [claims, logout]);

  const login = useCallback(
    async (email: string, password: string) => {
      const res = await api<{ access_token: string }>('POST', '/users/login', { body: { email, password }, auth: false });
      localStorage.setItem(STORAGE_KEY, res.access_token);
      tokenRef.current = res.access_token;
      setUser(null);
      setToken(res.access_token); // the restore effect above loads the profile
    },
    [],
  );

  const register = useCallback(
    async (name: string, email: string, password: string) => {
      await api('POST', '/users/register', { body: { name, email, password }, auth: false });
      await login(email, password);
    },
    [login],
  );

  const updateProfile = useCallback(async (patch: { name?: string; email?: string }) => {
    const sub = tokenRef.current && decodeJwt(tokenRef.current)?.claims.sub;
    if (!sub) throw new Error('Not signed in');
    const u = await api<User>('PATCH', `/users/${encodeURIComponent(sub)}`, { body: patch });
    setUser(u);
    return u;
  }, []);

  const refreshProfile = useCallback(async () => {
    if (tokenRef.current) await fetchProfile(tokenRef.current);
  }, [fetchProfile]);

  const rolesStale = useMemo(() => {
    if (!user) return false;
    const a = [...user.roles].sort().join(',');
    const b = [...roles].sort().join(',');
    return a !== b;
  }, [user, roles]);

  const hasRole = useCallback((...r: string[]) => r.some((x) => roles.includes(x)), [roles]);

  const value: AuthState = {
    status: token ? (loadingProfile ? 'loading' : 'authenticated') : 'guest',
    token, claims, roles, user, rolesStale, hasRole,
    login, register, logout, refreshProfile, updateProfile,
  };
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}
