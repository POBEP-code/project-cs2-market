'use strict';

const { handlePreflight, checkRateLimit, readJsonBody, sanitizeCurrency, sanitizeHashName, detectCategory } = require('./_lib/security');
const { isDbConfigured, getHistory, upsertItem, insertSnapshotsBatch, getLatestPricesMap } = require('./_lib/db');
const { computePeriodChange } = require('./_lib/stats');

const PERIOD_MS = {
  '24h': 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
  '30d': 30 * 24 * 3600 * 1000,
  '3m': 90 * 24 * 3600 * 1000,
  '6m': 180 * 24 * 3600 * 1000,
  '1y': 365 * 24 * 3600 * 1000,
  'all': Infinity,
};

module.exports = async function handler(req, res) {
  if (handlePreflight(req, res)) return;

  if (!isDbConfigured()) {
    return res.status(200).json({
      success: true,
      dbConfigured: false,
      points: [],
      message: 'DATABASE_URL не налаштовано — використовується локальний кеш браузера.',
    });
  }

  if (req.method === 'GET') {
    const mode = String(req.query.mode || 'single');
    const currency = sanitizeCurrency(req.query.currency || 1);

    if (mode === 'batch') {
      const names = String(req.query.names || '').split('||').map(sanitizeHashName).filter(Boolean).slice(0, 60);
      const latestMap = await getLatestPricesMap(names, currency);
      const result = {};
      for (const name of names) {
        const hist = await getHistory({ hashName: name, currency, limit: 180 });
        const latestPrice = (latestMap[name] && latestMap[name].priceCents) || (hist.length ? hist[hist.length - 1].p : null);
        result[name] = {
          latestPriceCents: latestPrice,
          volume: latestMap[name] ? latestMap[name].volume : null,
          updatedAt: latestMap[name] ? latestMap[name].updatedAt : null,
          c24h: computePeriodChange(hist, 24 * 3600 * 1000, latestPrice),
          c7d: computePeriodChange(hist, 7 * 24 * 3600 * 1000, latestPrice),
          c30d: computePeriodChange(hist, 30 * 24 * 3600 * 1000, latestPrice),
          pointsCount: hist.length,
        };
      }
      return res.status(200).json({ success: true, dbConfigured: true, currency, items: result });
    }

    const hashName = sanitizeHashName(req.query.hashName);
    if (!hashName) return res.status(400).json({ success: false, error: 'Missing hashName' });
    const periodKey = String(req.query.period || 'all').toLowerCase();
    const winMs = PERIOD_MS[periodKey] ?? Infinity;
    const sinceMs = Number.isFinite(winMs) ? Date.now() - winMs : null;

    const points = await getHistory({ hashName, currency, sinceMs, limit: 800 });
    return res.status(200).json({ success: true, dbConfigured: true, hashName, currency, points });
  }

  if (req.method === 'POST') {
    if (!checkRateLimit(req, 'history_post', 20, 60000)) {
      return res.status(429).json({ success: false, error: 'Too many requests' });
    }
    try {
      const body = await readJsonBody(req);
      const hashName = sanitizeHashName(body.hashName);
      const currency = sanitizeCurrency(body.currency || 1);
      if (!hashName || !Array.isArray(body.points)) {
        return res.status(400).json({ success: false, error: 'Invalid payload' });
      }
      const clean = body.points
        .slice(-400)
        .map((pt) => ({
          t: Number(pt && pt.t),
          p: Math.round(Number(pt && pt.p)),
          v: pt && pt.v != null && Number.isFinite(Number(pt.v)) ? Math.round(Number(pt.v)) : null,
        }))
        .filter((pt) => Number.isFinite(pt.t) && pt.t > 1300000000000 && pt.t <= Date.now() + 3600000 && Number.isFinite(pt.p) && pt.p > 0);

      await upsertItem({ hashName, iconUrl: body.iconUrl || null, category: detectCategory(hashName) });
      const inserted = await insertSnapshotsBatch(hashName, currency, clean, 'client_verified_import');
      return res.status(200).json({ success: true, dbConfigured: true, inserted });
    } catch {
      return res.status(400).json({ success: false, error: 'Invalid JSON body' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
