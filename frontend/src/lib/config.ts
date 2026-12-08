const rawUrl = (import.meta.env.VITE_API_URL ?? '').trim().replace(/\/+$/, '');
const forcedMock = (import.meta.env.VITE_API_MODE ?? '').trim().toLowerCase() === 'mock';

/** Demo mode: no gateway configured, every request is answered by the in-browser mock backend. */
export const IS_MOCK = forcedMock || !rawUrl;

/**
 * Base URL for API calls.
 * - dev: '/api', which the Vite proxy forwards to the gateway (no CORS needed)
 * - production build: the gateway URL itself (the gateway must allow this origin via CORS)
 */
export const API_BASE = IS_MOCK ? '' : import.meta.env.DEV ? '/api' : rawUrl;

/** Shown in the UI so people can tell which backend they are talking to. */
export const API_LABEL = IS_MOCK ? 'Demo backend (in-browser)' : rawUrl;

export const JWT_AUDIENCE = 'dcn-event-platform';
