'use strict';

const {
  handlePreflight,
  checkRateLimit,
  sanitizeCurrency,
  sanitizeHashName,
  detectCategory,
  parseSteamPriceToCents,
  parseLine1Points,
} = require('./_lib/security');
const { isDbConfigured, upsertItem, insertSnapshot, insertSnapshotsBatch, getHistory, getLatestPricesMap } = require('./_lib/db');
const { computePeriodChange } = require('./_lib/stats');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

async function fetchWithTimeout(url, timeoutMs = 11000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept': 'application/json, text/html, */*',
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  if (handlePreflight(req, res, { allowCredentials: false })) return;

  if (!checkRateLimit(req, 'steam', 60, 60000)) {
    return res.status(429).json({ success: false, error: 'Забагато запитів до сервера. Зачекайте хвилину.' });
  }

  const {
    type = '',
    query = '',
    hashName = '',
    currency = '1',
    start = '0',
    count = '25',
    sortColumn = 'popular',
    sortDir = 'desc',
  } = req.query || {};

  const safeCurrency = sanitizeCurrency(currency);

  try {
    if (type === 'search') {
      const q = String(query || '').trim().slice(0, 120);
      if (!q) {
        return res.status(400).json({ success: false, error: 'Missing query' });
      }
      const safeStart = Math.max(0, Math.min(parseInt(String(start), 10) || 0, 500));
      const safeCount = Math.max(5, Math.min(parseInt(String(count), 10) || 25, 50));
      const allowedSort = ['popular', 'price', 'name', 'quantity'];
      const safeSortCol = allowedSort.includes(sortColumn) ? sortColumn : 'popular';
      const safeSortDir = sortDir === 'asc' ? 'asc' : 'desc';

      const target =
        `https://steamcommunity.com/market/search/render/?appid=730&norender=1` +
        `&start=${safeStart}&count=${safeCount}` +
        `&sort_column=${safeSortCol}&sort_dir=${safeSortDir}` +
        `&query=${encodeURIComponent(q)}`;

      const r = await fetchWithTimeout(target, 12000);
      const text = await r.text();

      if (r.status === 200) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && Array.isArray(parsed.results) && isDbConfigured()) {
            const names = parsed.results.map((it) => it.hash_name).filter(Boolean);
            const changesMap = {};
            for (const item of parsed.results.slice(0, 20)) {
              const hn = item.hash_name || (item.asset_description && item.asset_description.market_hash_name);
              const icon = item.asset_description && item.asset_description.icon_url;
              if (hn) {
                upsertItem({ hashName: hn, iconUrl: icon || null, category: detectCategory(hn, (item.asset_description && item.asset_description.type) || '') }).catch(() => {});
                if (item.sell_price && item.sell_price > 0 && safeCurrency === 1) {
                  insertSnapshot({ hashName: hn, priceCents: item.sell_price, currency: 1, volume: null, source: 'steam_search' }).catch(() => {});
                }
                const hist = await getHistory({ hashName: hn, currency: safeCurrency, limit: 120 });
                if (hist.length >= 2) {
                  const latest = item.sell_price || hist[hist.length - 1].p;
                  changesMap[hn] = {
                    c24h: computePeriodChange(hist, 24 * 3600 * 1000, latest),
                    c7d: computePeriodChange(hist, 7 * 24 * 3600 * 1000, latest),
                    c30d: computePeriodChange(hist, 30 * 24 * 3600 * 1000, latest),
                    spark: hist.slice(-24).map((pt) => pt.p),
                  };
                }
              }
            }
            parsed._meta = { dbEnriched: true, totalCount: parsed.total_count || names.length, changes: changesMap };
            res.setHeader('Cache-Control', 's-maxage=180, stale-while-revalidate=360');
            return res.status(200).json(parsed);
          }
        } catch {
          // Fall through and return raw response
        }
      }

      res.setHeader('Cache-Control', 's-maxage=180, stale-while-revalidate=360');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(r.status).send(text);
    }

    if (type === 'price') {
      const safeName = sanitizeHashName(hashName);
      if (!safeName) {
        return res.status(400).json({ success: false, error: 'Missing hashName' });
      }
      const target =
        `https://steamcommunity.com/market/priceoverview/?appid=730` +
        `&currency=${safeCurrency}` +
        `&market_hash_name=${encodeURIComponent(safeName)}`;

      const r = await fetchWithTimeout(target, 11000);
      const text = await r.text();

      if (r.status === 200) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && parsed.success) {
            const cents = parseSteamPriceToCents(parsed.lowest_price || parsed.median_price);
            const vol = parsed.volume ? parseInt(String(parsed.volume).replace(/\D/g, ''), 10) : null;
            if (cents && isDbConfigured()) {
              await upsertItem({ hashName: safeName, category: detectCategory(safeName) });
              await insertSnapshot({
                hashName: safeName,
                priceCents: cents,
                currency: safeCurrency,
                volume: Number.isFinite(vol) ? vol : null,
                source: 'steam_overview',
              });
            }
          }
        } catch {
          // Do not fail response on optional DB write
        }
      }

      res.setHeader('Cache-Control', 's-maxage=180, stale-while-revalidate=360');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.status(r.status).send(text);
    }

    if (type === 'history') {
      const safeName = sanitizeHashName(hashName);
      if (!safeName) {
        return res.status(400).json({ success: false, error: 'Missing hashName' });
      }
      const target = `https://steamcommunity.com/market/listings/730/${encodeURIComponent(safeName)}`;
      const r = await fetchWithTimeout(target, 14000);
      const html = await r.text();
      const parsedPts = parseLine1Points(html);

      if (parsedPts && parsedPts.length > 0 && isDbConfigured()) {
        await upsertItem({ hashName: safeName, category: detectCategory(safeName) });
        // Note: Steam listing page line1 is typically USD (currency=1)
        await insertSnapshotsBatch(safeName, 1, parsedPts, 'steam_line1');
      }

      // Extract raw line1 match for backward compatibility with existing frontend
      const rawMatch = html.match(/var\s+line1\s*=\s*(\[\[[\s\S]*?\]\])\s*;/);
      res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=1200');
      return res.status(r.status === 200 ? 200 : r.status).json({
        success: Boolean(parsedPts && parsedPts.length),
        currency: 1,
        note: 'Історія line1 зі сторінки Steam зазвичай повертається у USD.',
        prices: rawMatch ? JSON.parse(rawMatch[1]) : [],
        points: parsedPts || [],
      });
    }

    if (type === 'cached-prices') {
      const rawNames = String(req.query.names || '').split('||').map(sanitizeHashName).filter(Boolean).slice(0, 150);
      const prices = await getLatestPricesMap(rawNames, safeCurrency);
      return res.status(200).json({ success: true, currency: safeCurrency, prices });
    }

    return res.status(200).json({ ok: true, service: 'cs2-steam-proxy', version: '2.0.0' });
  } catch (err) {
    const isTimeout = err && err.name === 'AbortError';
    return res.status(isTimeout ? 504 : 502).json({
      success: false,
      error: isTimeout ? 'Steam timeout (12с)' : 'Не вдалося з’єднатися зі Steam API.',
    });
  }
};
