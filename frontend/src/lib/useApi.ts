import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';

/** GET a path and track loading / error / data, re-fetching when the path changes. */
export function useApi<T = unknown>(path: string | null, opts: { auth?: boolean } = {}) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState<boolean>(!!path);
  const [tick, setTick] = useState(0);
  const auth = opts.auth;
  const firstLoad = useRef(true);

  useEffect(() => {
    if (!path) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    api<T>('GET', path, { signal: ctrl.signal, auth })
      .then((d) => setData(d))
      .catch((e) => {
        if ((e as Error).name !== 'AbortError') setError(e);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) {
          setLoading(false);
          firstLoad.current = false;
        }
      });
    return () => ctrl.abort();
  }, [path, auth, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload, setData };
}

/** Pulls a list out of the common response envelopes ({items}, {data}, {results}, {content}) or a bare array. */
export function asList(body: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(body)) return body.filter((x) => x && typeof x === 'object') as Record<string, unknown>[];
  if (body && typeof body === 'object') {
    for (const k of ['items', 'data', 'results', 'content', 'events', 'records']) {
      const v = (body as Record<string, unknown>)[k];
      if (Array.isArray(v)) return v as Record<string, unknown>[];
    }
  }
  return null;
}
