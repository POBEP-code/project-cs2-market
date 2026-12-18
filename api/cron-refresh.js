'use strict';

const { isDbConfigured, getTrackedItems, insertSnapshot } = require('./_lib/db');
const { parseSteamPriceToCents } = require('./_lib/security');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

module.exports = async function handler(req, res) {
  const cronSecret = (process.env.CRON_SECRET || '').trim();
  const authHeader = req.headers.authorization || '';
  if (cronSecret && authHeader !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!isDbConfigured()) {
    return res.status(200).json({ ok: false, reason: 'DATABASE_URL not configured' });
  }

  // Respect Steam rate limits: refresh up to 12 tracked items per cron tick
  const items = await getTrackedItems(12);
  let updated = 0;
  let failed = 0;

  for (const hashName of items) {
    try {
      const url = `https://steamcommunity.com/market/priceoverview/?appid=730&currency=1&market_hash_name=${encodeURIComponent(hashName)}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': UA } });
      if (r.status === 429) break;
      if (r.ok) {
        const d = await r.json();
        const cents = parseSteamPriceToCents(d && (d.lowest_price || d.median_price));
        const vol = d && d.volume ? parseInt(String(d.volume).replace(/\D/g, ''), 10) : null;
        if (cents) {
          const ok = await insertSnapshot({ hashName, priceCents: cents, currency: 1, volume: Number.isFinite(vol) ? vol : null, source: 'cron_auto' });
          if (ok) updated += 1;
        }
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
    await new Promise((r) => setTimeout(r, 900));
  }

  return res.status(200).json({ ok: true, checked: items.length, updated, failed });
};
