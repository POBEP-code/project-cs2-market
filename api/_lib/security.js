'use strict';

const rateBuckets = new Map();

function applyCors(req, res, { allowCredentials = true } = {}) {
  const origin = req.headers.origin;
  const appUrl = (process.env.APP_URL || '').replace(/\/+$/, '');

  if (allowCredentials && origin) {
    // Allow exact same host or configured APP_URL for credentialed endpoints
    const reqHost = req.headers['x-forwarded-host'] || req.headers.host || '';
    const allowed =
      (appUrl && origin === appUrl) ||
      (reqHost && (origin === `https://${reqHost}` || origin === `http://${reqHost}`));
    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
  } else if (!allowCredentials) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function handlePreflight(req, res, opts) {
  applyCors(req, res, opts);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return true;
  }
  return false;
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkRateLimit(req, bucketName, maxRequests = 30, windowMs = 60000) {
  const key = `${bucketName}:${getClientIp(req)}`;
  const now = Date.now();
  let entry = rateBuckets.get(key);
  if (!entry || now - entry.start > windowMs) {
    entry = { start: now, count: 0 };
    rateBuckets.set(key, entry);
  }
  entry.count += 1;

  // Periodic cleanup to avoid unbounded memory growth on warm instances
  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (now - v.start > windowMs * 2) rateBuckets.delete(k);
    }
  }

  return entry.count <= maxRequests;
}

function readJsonBody(req, maxBytes = 512 * 1024) {
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string') {
    try {
      return Promise.resolve(JSON.parse(req.body));
    } catch {
      return Promise.reject(new Error('INVALID_JSON'));
    }
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function getBaseUrl(req) {
  const configured = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured;
  }
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
  return `${proto}://${host}`;
}

function sanitizeCurrency(val) {
  const n = Number(val);
  return [1, 3, 18].includes(n) ? n : 1;
}

function sanitizeHashName(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 180) return '';
  return trimmed;
}

function detectCategory(hashName, typeStr = '') {
  const s = `${hashName} ${typeStr}`.toLowerCase();
  if (hashName.includes('★') && (s.includes('gloves') || s.includes('wraps'))) return 'Рукавички';
  if (hashName.includes('★') || s.includes('knife') || s.includes('karambit') || s.includes('bayonet') || s.includes('butterfly')) return 'Ножі';
  if (s.includes('sticker')) return 'Наклейки';
  if (s.includes('case') || s.includes('capsule') || s.includes('container')) return 'Кейси';
  if (hashName.includes('|')) return 'Скіни';
  return 'Інше';
}

function parseSteamPriceToCents(str) {
  if (!str || typeof str !== 'string') return null;
  let s = str.replace(/,--/g, '.00').replace(/[^\d.,]/g, '').trim();
  if (!s) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot > -1 && lastComma > -1) {
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma > -1) {
    const after = s.length - lastComma - 1;
    s = after <= 2 ? s.replace(',', '.') : s.replace(/,/g, '');
  }
  const num = parseFloat(s);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100);
}

function parseLine1Points(html) {
  const m = String(html || '').match(/var\s+line1\s*=\s*(\[\[[\s\S]*?\]\])\s*;/);
  if (!m) return null;
  try {
    const arr = JSON.parse(m[1]);
    if (!Array.isArray(arr)) return null;
    const pts = [];
    for (const pt of arr) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const ts = Date.parse(pt[0]);
      const p = Math.round(Number(pt[1]) * 100);
      const v = pt[2] != null ? parseInt(String(pt[2]).replace(/\D/g, ''), 10) : null;
      if (Number.isFinite(ts) && Number.isFinite(p) && p > 0) {
        pts.push({ t: ts, p, v: Number.isFinite(v) ? v : null });
      }
    }
    return pts.length > 0 ? pts.sort((a, b) => a.t - b.t) : null;
  } catch {
    return null;
  }
}

module.exports = {
  applyCors,
  handlePreflight,
  getClientIp,
  checkRateLimit,
  readJsonBody,
  getBaseUrl,
  sanitizeCurrency,
  sanitizeHashName,
  detectCategory,
  parseSteamPriceToCents,
  parseLine1Points,
};
