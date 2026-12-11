// Tiny API client. Every service sits behind the gateway at /api/<service>.
const TOKEN_KEY = 'geotify.token';

export const session = {
  get token() {
    return localStorage.getItem(TOKEN_KEY);
  },
  set token(t) {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  },
};

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(path, { method = 'GET', body, params } = {}) {
  let url = `/api${path}`;
  if (params) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
    if ([...qs].length) url += `?${qs}`;
  }
  const headers = { 'Content-Type': 'application/json' };
  if (session.token) headers.Authorization = `Bearer ${session.token}`;
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && session.token) {
      session.token = null;
      window.dispatchEvent(new Event('geotify:logout'));
    }
    throw new ApiError(res.status, data.error || `Request failed (${res.status})`);
  }
  return data;
}

/** Location fields to attach to requests that need presence. */
// `acc` (accuracy in meters) lets the server count you as here when your
// location is rough but its accuracy circle reaches the zone.
export const locParams = (loc) => (loc ? { lat: loc.lat, lng: loc.lng, acc: Math.round(loc.accuracy || 0) } : {});

export function timeLeft(iso) {
  if (new Date(iso).getUTCFullYear() >= 9999) return '∞ Permanent';
  const ms = new Date(iso) - Date.now();
  if (ms <= 0) return 'expired';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h left`;
  return h > 0 ? `${h}h ${m}m left` : `${m}m left`;
}

export function timeAgo(iso) {
  const s = Math.floor((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
