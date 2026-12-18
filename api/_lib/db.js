'use strict';

let poolInstance = null;

function isDbConfigured() {
  return Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim().startsWith('postgres'));
}

function getPool() {
  if (!isDbConfigured()) return null;
  if (poolInstance) return poolInstance;

  let pg;
  try {
    pg = require('pg');
  } catch {
    return null;
  }

  const connStr = process.env.DATABASE_URL.trim();
  const isLocal = /localhost|127\.0\.0\.1/.test(connStr);

  poolInstance = new pg.Pool({
    connectionString: connStr,
    max: 5,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 8000,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  });
  return poolInstance;
}

async function query(text, params = []) {
  const pool = getPool();
  if (!pool) return null;
  return pool.query(text, params);
}

async function upsertItem({ hashName, iconUrl = null, category = 'Інше' }) {
  if (!isDbConfigured() || !hashName) return;
  try {
    await query(
      `INSERT INTO items (market_hash_name, icon_url, category, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (market_hash_name)
       DO UPDATE SET
         icon_url = COALESCE(NULLIF(EXCLUDED.icon_url, ''), items.icon_url),
         category = CASE WHEN EXCLUDED.category <> 'Інше' THEN EXCLUDED.category ELSE items.category END,
         updated_at = NOW()`,
      [hashName, iconUrl || null, category || 'Інше']
    );
  } catch {
    // Non-fatal: DB table might not be migrated yet
  }
}

async function insertSnapshot({ hashName, priceCents, currency = 1, volume = null, source = 'steam_overview', recordedAt = null }) {
  if (!isDbConfigured() || !hashName || !Number.isFinite(priceCents) || priceCents <= 0) return false;
  try {
    const ts = recordedAt ? new Date(recordedAt) : new Date();
    // Round live snapshots to 2-minute buckets to avoid duplicate bloat
    if (!recordedAt) {
      const bucketMs = 2 * 60 * 1000;
      ts.setTime(Math.floor(ts.getTime() / bucketMs) * bucketMs);
    }
    await query(
      `INSERT INTO price_snapshots (market_hash_name, currency, price_cents, volume, source, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (market_hash_name, currency, recorded_at)
       DO UPDATE SET price_cents = EXCLUDED.price_cents, volume = COALESCE(EXCLUDED.volume, price_snapshots.volume)`,
      [hashName, Number(currency), Math.round(priceCents), volume != null && Number.isFinite(volume) ? Math.round(volume) : null, source, ts.toISOString()]
    );
    return true;
  } catch {
    return false;
  }
}

async function insertSnapshotsBatch(hashName, currency, points, source = 'steam_line1') {
  if (!isDbConfigured() || !Array.isArray(points) || !points.length) return 0;
  const sliced = points.slice(-400);
  let inserted = 0;
  const pool = getPool();
  if (!pool) return 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const pt of sliced) {
      if (!pt || !Number.isFinite(pt.t) || !Number.isFinite(pt.p) || pt.p <= 0) continue;
      await client.query(
        `INSERT INTO price_snapshots (market_hash_name, currency, price_cents, volume, source, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (market_hash_name, currency, recorded_at) DO NOTHING`,
        [hashName, Number(currency), Math.round(pt.p), pt.v != null && Number.isFinite(pt.v) ? Math.round(pt.v) : null, source, new Date(pt.t).toISOString()]
      );
      inserted += 1;
    }
    await client.query('COMMIT');
  } catch {
    await client.query('ROLLBACK').catch(() => {});
  } finally {
    client.release();
  }
  return inserted;
}

async function getHistory({ hashName, currency = 1, sinceMs = null, limit = 500 }) {
  if (!isDbConfigured()) return [];
  try {
    const safeLimit = Math.min(Math.max(Number(limit) || 500, 10), 2000);
    const params = [hashName, Number(currency)];
    let where = 'WHERE market_hash_name = $1 AND currency = $2';
    if (sinceMs && Number.isFinite(sinceMs)) {
      params.push(new Date(sinceMs).toISOString());
      where += ` AND recorded_at >= $${params.length}`;
    }
    params.push(safeLimit);
    const res = await query(
      `SELECT recorded_at, price_cents, volume, source
       FROM (
         SELECT recorded_at, price_cents, volume, source
         FROM price_snapshots
         ${where}
         ORDER BY recorded_at DESC
         LIMIT $${params.length}
       ) sub
       ORDER BY recorded_at ASC`,
      params
    );
    if (!res) return [];
    return res.rows.map((r) => ({
      t: new Date(r.recorded_at).getTime(),
      p: Number(r.price_cents),
      v: r.volume != null ? Number(r.volume) : null,
      s: r.source,
    }));
  } catch {
    return [];
  }
}

async function getLatestPricesMap(hashNames, currency = 1) {
  const out = {};
  if (!isDbConfigured() || !Array.isArray(hashNames) || !hashNames.length) return out;
  try {
    const unique = [...new Set(hashNames.filter(Boolean))].slice(0, 200);
    const res = await query(
      `SELECT DISTINCT ON (market_hash_name)
         market_hash_name, price_cents, volume, recorded_at
       FROM price_snapshots
       WHERE market_hash_name = ANY($1::text[]) AND currency = $2
       ORDER BY market_hash_name, recorded_at DESC`,
      [unique, Number(currency)]
    );
    if (res) {
      for (const r of res.rows) {
        out[r.market_hash_name] = {
          priceCents: Number(r.price_cents),
          volume: r.volume != null ? Number(r.volume) : null,
          updatedAt: new Date(r.recorded_at).getTime(),
        };
      }
    }
  } catch {
    // Graceful fallback
  }
  return out;
}

async function getLatestForecast(hashName, currency = 1, maxAgeMs = 30 * 60 * 1000) {
  if (!isDbConfigured()) return null;
  try {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    const res = await query(
      `SELECT model, current_price_cents, payload, created_at
       FROM ai_forecasts
       WHERE market_hash_name = $1 AND currency = $2 AND created_at >= $3
       ORDER BY created_at DESC
       LIMIT 1`,
      [hashName, Number(currency), cutoff]
    );
    if (!res || !res.rows.length) return null;
    const row = res.rows[0];
    return {
      ...row.payload,
      model: row.model,
      cached: true,
      generatedAt: new Date(row.created_at).getTime(),
    };
  } catch {
    return null;
  }
}

async function saveForecast({ hashName, currency = 1, model, currentPriceCents, payload }) {
  if (!isDbConfigured()) return false;
  try {
    await query(
      `INSERT INTO ai_forecasts (market_hash_name, currency, model, current_price_cents, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [hashName, Number(currency), model, Math.round(currentPriceCents), JSON.stringify(payload)]
    );
    return true;
  } catch {
    return false;
  }
}

async function getTrackedItems(limit = 40) {
  if (!isDbConfigured()) return [];
  try {
    const res = await query(
      `SELECT market_hash_name FROM v_tracked_items LIMIT $1`,
      [Math.min(Math.max(Number(limit) || 40, 1), 100)]
    );
    return res ? res.rows.map((r) => r.market_hash_name) : [];
  } catch {
    return [];
  }
}

async function getUserWatchlist(steamId) {
  if (!isDbConfigured() || !steamId) return [];
  const res = await query(
    `SELECT market_hash_name, icon_url, category, added_at
     FROM user_watchlists
     WHERE steam_id = $1
     ORDER BY added_at DESC`,
    [steamId]
  );
  return res ? res.rows : [];
}

async function syncUserWatchlist(steamId, items) {
  if (!isDbConfigured() || !steamId || !Array.isArray(items)) return false;
  const pool = getPool();
  if (!pool) return false;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM user_watchlists WHERE steam_id = $1', [steamId]);
    for (const it of items.slice(0, 100)) {
      if (!it || !it.hashName) continue;
      await client.query(
        `INSERT INTO user_watchlists (steam_id, market_hash_name, icon_url, category)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (steam_id, market_hash_name) DO NOTHING`,
        [steamId, String(it.hashName).slice(0, 180), it.iconUrl || null, it.category || 'Інше']
      );
    }
    await client.query('COMMIT');
    return true;
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    return false;
  } finally {
    client.release();
  }
}

module.exports = {
  isDbConfigured,
  query,
  upsertItem,
  insertSnapshot,
  insertSnapshotsBatch,
  getHistory,
  getLatestPricesMap,
  getLatestForecast,
  saveForecast,
  getTrackedItems,
  getUserWatchlist,
  syncUserWatchlist,
};
