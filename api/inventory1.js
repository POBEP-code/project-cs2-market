'use strict';

const { handlePreflight, checkRateLimit, sanitizeCurrency, detectCategory, parseSteamPriceToCents } = require('./_lib/security');
const { verifySession } = require('./_lib/session');
const { isDbConfigured, getLatestPricesMap, upsertItem, insertSnapshot } = require('./_lib/db');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

function extractRarity(tags) {
  if (!Array.isArray(tags)) return null;
  const r = tags.find((t) => t.category === 'Rarity');
  if (!r) return null;
  return {
    name: r.localized_tag_name || r.internal_name || '',
    color: r.color ? `#${String(r.color).replace(/^#/, '')}` : null,
  };
}

function extractWear(tags, hashName) {
  const m = String(hashName || '').match(/\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)$/);
  if (m) return m[1];
  if (!Array.isArray(tags)) return null;
  const w = tags.find((t) => t.category === 'Exterior');
  return w ? (w.localized_tag_name || null) : null;
}

async function fetchInventoryPage(steamId, startAssetId = null) {
  const params = new URLSearchParams({ l: 'english', count: '1000' });
  if (startAssetId) params.set('start_assetid', startAssetId);
  const url = `https://steamcommunity.com/inventory/${steamId}/730/2?${params.toString()}`;

  const r = await fetch(url, {
    signal: AbortSignal.timeout(13000),
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });

  if (r.status === 403) {
    const err = new Error('INVENTORY_PRIVATE');
    err.code = 'INVENTORY_PRIVATE';
    throw err;
  }
  if (r.status === 429) {
    const err = new Error('RATE_LIMITED');
    err.code = 'RATE_LIMITED';
    throw err;
  }
  if (r.status === 401) {
    const err = new Error('INVENTORY_PRIVATE');
    err.code = 'INVENTORY_PRIVATE';
    throw err;
  }
  if (!r.ok) {
    const err = new Error(`STEAM_HTTP_${r.status}`);
    err.code = 'STEAM_UNAVAILABLE';
    err.status = r.status;
    throw err;
  }

  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const err = new Error('INVENTORY_PRIVATE');
    err.code = 'INVENTORY_PRIVATE';
    throw err;
  }

  if (json === null || json.success === 0) {
    const err = new Error('INVENTORY_PRIVATE');
    err.code = 'INVENTORY_PRIVATE';
    throw err;
  }

  return json;
}

async function fetchLivePriceCents(hashName, currency) {
  const url = `https://steamcommunity.com/market/priceoverview/?appid=730&currency=${currency}&market_hash_name=${encodeURIComponent(hashName)}`;
  const r = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { 'User-Agent': UA },
  });
  if (!r.ok) return null;
  const d = await r.json();
  if (!d || !d.success) return null;
  const cents = parseSteamPriceToCents(d.lowest_price || d.median_price);
  const volume = d.volume ? parseInt(String(d.volume).replace(/\D/g, ''), 10) : null;
  if (!cents) return null;
  return { priceCents: cents, volume: Number.isFinite(volume) ? volume : null };
}

module.exports = async function handler(req, res) {
  if (handlePreflight(req, res)) return;

  const session = verifySession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      error: 'NOT_AUTHENTICATED',
      message: 'Спочатку підключіть свій акаунт Steam через кнопку «Connect Steam».',
    });
  }

  if (!checkRateLimit(req, 'inventory', 15, 60000)) {
    return res.status(429).json({
      success: false,
      error: 'RATE_LIMITED',
      message: 'Забагато оновлень інвентарю. Зачекайте хвилину та спробуйте знову.',
    });
  }

  const currency = sanitizeCurrency(req.query.currency || 1);
  const enrichLive = req.query.enrichPrices === '1';

  try {
    const grouped = new Map();
    let totalAssetCount = 0;
    let lastAssetId = null;

    // Max 5 pages (up to 5,000 items) within serverless timeout
    for (let page = 0; page < 5; page++) {
      const data = await fetchInventoryPage(session.steamId, lastAssetId);
      const assets = Array.isArray(data.assets) ? data.assets : [];
      const descriptions = Array.isArray(data.descriptions) ? data.descriptions : [];

      const descMap = new Map();
      for (const d of descriptions) {
        descMap.set(`${d.classid}_${d.instanceid}`, d);
      }

      totalAssetCount += assets.length;

      for (const asset of assets) {
        const desc = descMap.get(`${asset.classid}_${asset.instanceid}`);
        if (!desc) continue;
        const hashName = desc.market_hash_name || desc.name;
        if (!hashName) continue;
        const amount = Math.max(1, parseInt(asset.amount, 10) || 1);

        if (!grouped.has(hashName)) {
          grouped.set(hashName, {
            hashName,
            name: desc.name || hashName,
            iconUrl: desc.icon_url || '',
            type: desc.type || '',
            category: detectCategory(hashName, desc.type || ''),
            rarity: extractRarity(desc.tags),
            wear: extractWear(desc.tags, hashName),
            marketable: Boolean(desc.marketable === 1),
            tradable: Boolean(desc.tradable === 1),
            quantity: 0,
            unitPriceCents: null,
            totalValueCents: null,
            volume: null,
            priceUpdatedAt: null,
          });
        }
        grouped.get(hashName).quantity += amount;
      }

      if (data.more_items && data.last_assetid) {
        lastAssetId = String(data.last_assetid);
      } else {
        break;
      }
    }

    const items = Array.from(grouped.values());
    const marketableNames = items.filter((it) => it.marketable).map((it) => it.hashName);

    // Enrich with real DB cached prices first
    const dbPrices = await getLatestPricesMap(marketableNames, currency);
    for (const it of items) {
      const p = dbPrices[it.hashName];
      if (p && p.priceCents > 0) {
        it.unitPriceCents = p.priceCents;
        it.totalValueCents = p.priceCents * it.quantity;
        it.volume = p.volume;
        it.priceUpdatedAt = p.updatedAt;
      }
      if (isDbConfigured() && it.marketable) {
        upsertItem({ hashName: it.hashName, iconUrl: it.iconUrl || null, category: it.category }).catch(() => {});
      }
    }

    // Optional live price enrichment for up to 5 missing marketable items per call
    if (enrichLive) {
      const missing = items.filter((it) => it.marketable && it.unitPriceCents == null).slice(0, 5);
      for (const it of missing) {
        try {
          const live = await fetchLivePriceCents(it.hashName, currency);
          if (live) {
            it.unitPriceCents = live.priceCents;
            it.totalValueCents = live.priceCents * it.quantity;
            it.volume = live.volume;
            it.priceUpdatedAt = Date.now();
            if (isDbConfigured()) {
              insertSnapshot({ hashName: it.hashName, priceCents: live.priceCents, currency, volume: live.volume, source: 'steam_inventory_sync' }).catch(() => {});
            }
          }
        } catch {
          // Skip transient price error gracefully
        }
        await new Promise((r) => setTimeout(r, 350));
      }
    }

    items.sort((a, b) => (b.totalValueCents || 0) - (a.totalValueCents || 0) || b.quantity - a.quantity);

    const pricedTotalCents = items.reduce((acc, it) => acc + (it.totalValueCents || 0), 0);
    const pricedUnique = items.filter((it) => it.unitPriceCents != null).length;

    return res.status(200).json({
      success: true,
      steamId: session.steamId,
      personaName: session.personaName,
      currency,
      totalAssets: totalAssetCount,
      uniqueItems: items.length,
      pricedUnique,
      totalValueCents: pricedTotalCents,
      fetchedAt: Date.now(),
      items,
    });
  } catch (err) {
    if (err.code === 'INVENTORY_PRIVATE') {
      return res.status(403).json({
        success: false,
        error: 'INVENTORY_PRIVATE',
        message: 'Ваш інвентар CS2 приватний або прихований. Відкрийте Steam → Профіль → Редагувати → Приватність → Інвентар: «Відкритий» і спробуйте ще раз.',
      });
    }
    if (err.code === 'RATE_LIMITED') {
      return res.status(429).json({
        success: false,
        error: 'RATE_LIMITED',
        message: 'Steam тимчасово обмежив запити (HTTP 429). Зачекайте кілька хвилин і оновіть інвентар.',
      });
    }
    return res.status(502).json({
      success: false,
      error: 'STEAM_UNAVAILABLE',
      message: 'Інвентар тимчасово недоступний через помилку відповіді Steam.',
    });
  }
};
