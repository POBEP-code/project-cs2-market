'use strict';

const crypto = require('crypto');

const COOKIE_NAME = 'cs2_session';
const SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 days

function getSecret() {
  return (process.env.SESSION_SECRET || '').trim();
}

function isSessionConfigured() {
  return getSecret().length >= 16;
}

function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url');
}

function sign(data, secret) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function createSessionToken(payload) {
  const secret = getSecret();
  if (!secret || secret.length < 16) {
    throw new Error('SESSION_SECRET_MISSING');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const body = {
    steamId: String(payload.steamId),
    personaName: String(payload.personaName || `Steam ${payload.steamId}`).slice(0, 80),
    avatar: typeof payload.avatar === 'string' && payload.avatar.startsWith('https://') ? payload.avatar : '',
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SEC,
  };
  const encoded = base64UrlEncode(JSON.stringify(body));
  const sig = sign(encoded, secret);
  return `${encoded}.${sig}`;
}

function verifySession(req) {
  const secret = getSecret();
  if (!secret || secret.length < 16) return null;
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  if (!token || typeof token !== 'string') return null;

  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const encoded = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  const expectedSig = sign(encoded, secret);

  const a = Buffer.from(providedSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(encoded).toString('utf8'));
    if (!parsed || !/^\d{17}$/.test(String(parsed.steamId))) return null;
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function setSessionCookie(req, res, payload) {
  const token = createSessionToken(payload);
  const isSecure =
    (req.headers['x-forwarded-proto'] || '').includes('https') ||
    (process.env.APP_URL || '').startsWith('https://') ||
    process.env.NODE_ENV === 'production';

  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (isSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const isSecure =
    (req.headers['x-forwarded-proto'] || '').includes('https') ||
    (process.env.APP_URL || '').startsWith('https://') ||
    process.env.NODE_ENV === 'production';
  const parts = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

module.exports = {
  COOKIE_NAME,
  isSessionConfigured,
  verifySession,
  setSessionCookie,
  clearSessionCookie,
};
