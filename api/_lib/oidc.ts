import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { getDb, getLumiRevocation, recordLumiRevocation } from './db.js';

export const OIDC_SESSION_COOKIE = 'iykyk_lumi_session';
export const OIDC_STATE_COOKIE = 'iykyk_oidc_state';
const BACKCHANNEL_EVENT_URI = 'http://schemas.openid.net/event/backchannel-logout';
const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 14;
const STATE_MAX_AGE_SEC = 900;
const CALLBACK_CACHE_TTL_MS = 30_000;

export interface IykykLumiSession {
  sub: string;
  name: string;
  username: string | null;
  email: string | null;
  sessionVersion: number;
  issuedAt: number;
}

interface OidcStatePayload {
  state: string;
  codeVerifier: string;
  redirectTo: string;
  exp: number;
}

export interface OidcOverrides {
  enabled?: boolean;
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  sessionSecret?: string;
  publicUrl?: string;
  verifyJwt?: (token: string) => Promise<{ payload: Record<string, any>; protectedHeader: Record<string, any> }>;
  exchangeCode?: (params: { code: string; codeVerifier: string; redirectUri: string }) => Promise<IykykLumiSession>;
}

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(`iykyk-lumi:${secret}`).digest();
}

export function sealPayload(payload: unknown, secret: string): string {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64url');
}

export function unsealPayload<T>(token: string, secret: string): T | null {
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret), iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext) as T;
  } catch {
    return null;
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(val);
    } catch {
      result[name] = val;
    }
  }
  return result;
}

function serializeCookie(
  name: string,
  value: string,
  { maxAge, secure = false }: { maxAge?: number; secure?: boolean } = {},
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'SameSite=Lax', 'HttpOnly'];
  if (typeof maxAge === 'number') parts.push(`Max-Age=${maxAge}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function sanitizeRedirectTo(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) return fallback;
  return trimmed;
}

export function getOidcConfig(overrides: OidcOverrides = {}) {
  const issuer = String(overrides.issuer || process.env.XLUMI_ID_ISSUER || 'https://id.xlumi.cn').replace(/\/+$/, '');
  const clientId = String(overrides.clientId || process.env.XLUMI_ID_CLIENT_ID || 'iykyk').trim();
  const clientSecret = String(overrides.clientSecret ?? process.env.XLUMI_ID_CLIENT_SECRET ?? '').trim();
  const sessionSecret = String(overrides.sessionSecret ?? (process.env.IYKYK_SESSION_SECRET || clientSecret)).trim();
  const publicUrl = String(overrides.publicUrl ?? process.env.IYKYK_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  const enabled = typeof overrides.enabled === 'boolean'
    ? overrides.enabled
    : Boolean(clientId && clientSecret && sessionSecret);

  return { issuer, clientId, clientSecret, sessionSecret, publicUrl, enabled };
}

let cachedJwks: { issuer: string; set: ReturnType<typeof createRemoteJWKSet> } | null = null;
function getJwks(issuer: string) {
  if (!cachedJwks || cachedJwks.issuer !== issuer) {
    cachedJwks = { issuer, set: createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`)) };
  }
  return cachedJwks.set;
}

export function resolveSessionFromRequest(
  req: Request,
  db?: Database.Database,
  overrides: OidcOverrides = {},
): IykykLumiSession | null {
  const cfg = getOidcConfig(overrides);
  if (!cfg.enabled || !cfg.sessionSecret) return null;
  const cookies = parseCookies(req.headers?.cookie);
  const raw = cookies[OIDC_SESSION_COOKIE];
  if (!raw) return null;
  const session = unsealPayload<IykykLumiSession>(raw, cfg.sessionSecret);
  if (!session || typeof session.sub !== 'string' || !session.sub) return null;

  const database = db || getDb();
  const rev = getLumiRevocation(database, session.sub);
  if (rev) {
    if ((session.issuedAt || 0) <= rev.revoked_before) return null;
    if ((session.sessionVersion || 1) < rev.session_version) return null;
  }
  return session;
}

export function registerAuthRoutes(app: Express, overrides: OidcOverrides = {}) {
  const cfg = getOidcConfig(overrides);
  const callbackInflight = new Map<string, Promise<IykykLumiSession>>();
  const callbackCompleted = new Map<string, { session: IykykLumiSession; createdAt: number }>();

  const resolveOrigin = (req: Request) => {
    if (cfg.publicUrl) return cfg.publicUrl;
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3300').split(',')[0].trim();
    return `${proto}://${host}`;
  };

  const isSecure = (req: Request) => resolveOrigin(req).startsWith('https://');

  const verifyJwt = async (token: string) => {
    if (overrides.verifyJwt) return overrides.verifyJwt(token);
    return jwtVerify(token, getJwks(cfg.issuer), {
      issuer: cfg.issuer,
      audience: cfg.clientId,
    });
  };

  const exchangeCode = async ({
    code,
    codeVerifier,
    redirectUri,
  }: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<IykykLumiSession> => {
    if (overrides.exchangeCode) {
      return overrides.exchangeCode({ code, codeVerifier, redirectUri });
    }
    const tokenRes = await fetch(`${cfg.issuer}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!tokenRes.ok) throw new Error(`Token exchange failed (${tokenRes.status})`);
    const tokens = (await tokenRes.json()) as { id_token?: string; access_token?: string };
    if (!tokens.id_token || !tokens.access_token) throw new Error('Missing tokens');
    const { payload: claims } = await verifyJwt(tokens.id_token);

    let userinfo: Record<string, any> = {};
    const infoRes = await fetch(`${cfg.issuer}/api/auth/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (infoRes.ok) {
      const parsed = (await infoRes.json().catch(() => null)) as Record<string, any> | null;
      if (parsed && typeof parsed === 'object') userinfo = parsed;
    } else if (infoRes.status === 401 || infoRes.status === 403) {
      throw new Error(`UserInfo denied (${infoRes.status})`);
    }

    const sub = String(userinfo.sub || claims.sub || '').trim();
    if (!sub) throw new Error('Missing sub claim');
    const usernameRaw = userinfo.preferred_username ?? userinfo.username ?? claims.preferred_username ?? claims.username;
    const nameRaw = userinfo.name ?? claims.name ?? usernameRaw ?? 'xLumi 用户';
    const svRaw = userinfo.session_version ?? claims.session_version;
    return {
      sub,
      name: String(nameRaw || 'xLumi 用户'),
      username: typeof usernameRaw === 'string' && usernameRaw ? usernameRaw : null,
      email: typeof (userinfo.email ?? claims.email) === 'string' ? (userinfo.email ?? claims.email) : null,
      sessionVersion: typeof svRaw === 'number' ? svRaw : 1,
      issuedAt: Date.now(),
    };
  };

  const exchangeCodeIdempotent = async (params: {
    state: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<IykykLumiSession> => {
    const key = `${params.state}:${params.code}`;
    const now = Date.now();
    for (const [k, v] of callbackCompleted.entries()) {
      if (now - v.createdAt > CALLBACK_CACHE_TTL_MS) callbackCompleted.delete(k);
    }
    const hit = callbackCompleted.get(key);
    if (hit) return hit.session;
    const existing = callbackInflight.get(key);
    if (existing) return existing;
    const promise = exchangeCode({
      code: params.code,
      codeVerifier: params.codeVerifier,
      redirectUri: params.redirectUri,
    })
      .then((session) => {
        callbackCompleted.set(key, { session, createdAt: Date.now() });
        return session;
      })
      .finally(() => {
        callbackInflight.delete(key);
      });
    callbackInflight.set(key, promise);
    return promise;
  };

  app.get('/api/auth/session', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = resolveSessionFromRequest(req, undefined, overrides);
    res.json({
      enabled: cfg.enabled,
      issuer: cfg.issuer,
      authenticated: Boolean(user),
      user: user ? { sub: user.sub, name: user.name, username: user.username, email: user.email } : null,
    });
  });

  app.get('/api/auth/login', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const origin = resolveOrigin(req);
    const redirectTo = sanitizeRedirectTo(req.query?.redirectTo, '/');
    if (!cfg.enabled) {
      return res.redirect(302, redirectTo);
    }
    const state = crypto.randomBytes(24).toString('base64url');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const authUrl = new URL(`${cfg.issuer}/api/auth/oauth2/authorize`);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', cfg.clientId);
    authUrl.searchParams.set('redirect_uri', `${origin}/api/auth/callback/xlumi`);
    authUrl.searchParams.set('scope', 'openid profile email');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    const sealed = sealPayload(
      { state, codeVerifier, redirectTo, exp: Date.now() + STATE_MAX_AGE_SEC * 1000 } satisfies OidcStatePayload,
      cfg.sessionSecret,
    );
    res.setHeader('Set-Cookie', serializeCookie(OIDC_STATE_COOKIE, sealed, { maxAge: STATE_MAX_AGE_SEC, secure: isSecure(req) }));
    return res.redirect(302, authUrl.toString());
  });

  app.get('/api/auth/callback/xlumi', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const origin = resolveOrigin(req);
    if (!cfg.enabled) {
      return res.redirect(302, '/');
    }
    const cookies = parseCookies(req.headers?.cookie);
    const stateRaw = cookies[OIDC_STATE_COOKIE];
    const stored = stateRaw ? unsealPayload<OidcStatePayload>(stateRaw, cfg.sessionSecret) : null;
    const redirectTo = sanitizeRedirectTo(stored?.redirectTo, '/');
    const clearState = serializeCookie(OIDC_STATE_COOKIE, '', { maxAge: 0, secure: isSecure(req) });

    const error = typeof req.query?.error === 'string' ? req.query.error : '';
    const code = typeof req.query?.code === 'string' ? req.query.code : '';
    const state = typeof req.query?.state === 'string' ? req.query.state : '';

    if (error || !code || !state || !stored || stored.state !== state || Date.now() > stored.exp) {
      if (!error && code && state && !stored && resolveSessionFromRequest(req, undefined, overrides)) {
        return res.redirect(302, redirectTo);
      }
      res.setHeader('Set-Cookie', clearState);
      return res.redirect(302, redirectTo);
    }

    try {
      const session = await exchangeCodeIdempotent({
        state,
        code,
        codeVerifier: stored.codeVerifier,
        redirectUri: `${origin}/api/auth/callback/xlumi`,
      });
      const sealedSession = sealPayload(session, cfg.sessionSecret);
      res.setHeader('Set-Cookie', [
        clearState,
        serializeCookie(OIDC_SESSION_COOKIE, sealedSession, { maxAge: SESSION_MAX_AGE_SEC, secure: isSecure(req) }),
      ]);
      return res.redirect(302, redirectTo);
    } catch (err) {
      console.error('[iykyk/oidc] Callback failed:', err instanceof Error ? err.message : String(err));
      res.setHeader('Set-Cookie', clearState);
      return res.redirect(302, redirectTo);
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', [
      serializeCookie(OIDC_SESSION_COOKIE, '', { maxAge: 0, secure: isSecure(req) }),
      serializeCookie(OIDC_STATE_COOKIE, '', { maxAge: 0, secure: isSecure(req) }),
    ]);
    res.json({ ok: true });
  });

  app.get('/api/auth/logout', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', [
      serializeCookie(OIDC_SESSION_COOKIE, '', { maxAge: 0, secure: isSecure(req) }),
      serializeCookie(OIDC_STATE_COOKIE, '', { maxAge: 0, secure: isSecure(req) }),
    ]);
    res.redirect(302, sanitizeRedirectTo(req.query?.redirectTo, '/'));
  });

  app.post('/api/auth/backchannel-logout', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!cfg.enabled) {
      return res.status(200).json({ ok: true });
    }
    try {
      let logoutToken = '';
      if (typeof req.body === 'string') {
        logoutToken = new URLSearchParams(req.body).get('logout_token')?.trim() || '';
      } else if (req.body && typeof req.body === 'object' && typeof (req.body as any).logout_token === 'string') {
        logoutToken = (req.body as any).logout_token.trim();
      }
      if (!logoutToken) {
        return res.status(400).json({ error: 'invalid_request' });
      }
      const { payload, protectedHeader } = await verifyJwt(logoutToken);
      if (protectedHeader?.typ && protectedHeader.typ !== 'logout+jwt') {
        throw new Error('Invalid typ');
      }
      const events = payload?.events;
      if (!events || typeof events[BACKCHANNEL_EVENT_URI] !== 'object') {
        throw new Error('Missing backchannel-logout event');
      }
      const sub = typeof payload?.sub === 'string' ? payload.sub.trim() : '';
      if (!sub) throw new Error('Missing sub');
      const sv = typeof payload.session_version === 'number' ? payload.session_version : 0;
      recordLumiRevocation(getDb(), sub, sv, Date.now());
      return res.status(200).json({ ok: true });
    } catch (err) {
      console.error('[iykyk/oidc] Backchannel logout failed:', err instanceof Error ? err.message : String(err));
      return res.status(400).json({ error: 'invalid_token' });
    }
  });
}
