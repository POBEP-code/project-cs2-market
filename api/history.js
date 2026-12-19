'use strict';

// ============================================================
// CS2 Market Tracker — /api/history
// Загружает реальную историю цен через новый публичный метод
// Steam Community Market (QueryPriceHistory, обновление ноябрь 2026),
// с автоконвертацией валюты (USD → EUR/UAH), агрегацией и fallback.
// ============================================================

const {
  handlePreflight,
  checkRateLimit,
  sanitizeCurrency,
  sanitizeHashName,
  detectCategory,
  parseLine1Points,
} = require('./_lib/security');
const { isDbConfigured, upsertItem, insertSnapshotsBatch } = require('./_lib/db');

const CURRENCY_LABELS = { 1: 'USD', 3: 'EUR', 18: 'UAH' };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

/**
 * Локальный парсер строковых цен Steam (например, "$28.30", "1 269,00 ₴", "0,15€")
 * в целочисленные центы/копейки.
 */
function parseSteamPriceToCents(str) {
  if (!str || typeof str !== 'string') return null;
  let s = str.replace(/,--/g, '.00').replace(/[^\d.,]/g, '').trim();
  if (!s) return null;
  const ld = s.lastIndexOf('.');
  const lc = s.lastIndexOf(',');
  if (ld > -1 && lc > -1) {
    s = lc > ld ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lc > -1) {
    s = (s.length - lc - 1) <= 2 ? s.replace(',', '.') : s.replace(/,/g, '');
  }
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

/**
 * Ограничивает ожидание любого Promise (например, холодного старта PostgreSQL),
 * безопасно перехватывая поздний rejection и не допуская 504 FUNCTION_INVOCATION_TIMEOUT.
 */
function runWithDeadline(fn, ms, label = 'operation') {
  let timer = null;
  const work = Promise.resolve().then(fn);
  work.catch((err) => console.warn(`${label} late error:`, err && err.message));
  return Promise.race([
    work,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Запрашивает текущую цену через priceoverview в указанной валюте.
 */
async function fetchOverviewCents(hashName, currency, timeoutMs = 3000) {
  const url = `https://steamcommunity.com/market/priceoverview/?appid=730&currency=${currency}&market_hash_name=${encodeURIComponent(hashName)}`;
  const r = await fetch(url, {
    signal: AbortSignal.timeout(Math.max(600, timeoutMs)),
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': 'https://steamcommunity.com/market/',
    },
  });
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  if (!d || d.success === false) return null;
  return parseSteamPriceToCents(d.lowest_price || d.median_price);
}

/**
 * Получает курс конвертации из USD в целевую валюту (EUR или UAH).
 * Сначала использует открытый FX API, при сбое — соотношение цен Steam.
 */
async function fetchUsdRate(targetCurrency, hashName, maxMs = 3000) {
  if (targetCurrency === 1) return { rate: 1, rateSource: 'native_usd' };
  const targetCode = CURRENCY_LABELS[targetCurrency];
  if (!targetCode) return null;

  const fxStart = Date.now();
  const fxLeft = () => Math.max(0, maxMs - (Date.now() - fxStart));

  // 1. Точный рыночный курс USD → EUR/UAH
  if (fxLeft() >= 700) {
    try {
      const fxRes = await fetch('https://open.er-api.com/v6/latest/USD', {
        signal: AbortSignal.timeout(Math.min(2000, fxLeft())),
        headers: { 'Accept': 'application/json' },
      });
      if (fxRes.ok) {
        const fx = await fxRes.json();
        const rate = fx && fx.rates ? Number(fx.rates[targetCode]) : NaN;
        if (Number.isFinite(rate) && rate > 0.05 && rate < 1000) {
          return { rate, rateSource: 'open_er_api' };
        }
      }
    } catch (err) {
      console.warn('FX API fallback triggered:', err && err.message);
    }
  }

  // 2. Запасной вариант — отношение Steam priceoverview (целевая валюта / USD)
  if (fxLeft() >= 800) {
    try {
      const ratioTimeout = Math.min(2000, fxLeft());
      const [targetCents, usdCents] = await Promise.all([
        fetchOverviewCents(hashName, targetCurrency, ratioTimeout),
        fetchOverviewCents(hashName, 1, ratioTimeout),
      ]);
      if (targetCents && usdCents && usdCents > 0) {
        const rate = targetCents / usdCents;
        if (Number.isFinite(rate) && rate > 0.05 && rate < 1000) {
          return { rate, rateSource: 'steam_price_ratio' };
        }
      }
    } catch (err) {
      console.warn('Steam ratio FX fallback failed:', err && err.message);
    }
  }

  return null;
}

/**
 * Сжимает многолетний ряд (5000+ точек) так, чтобы сохранить полную точность
 * для 24H/7D/30D/1Y/ALL, но не перегружать браузер и Neon PostgreSQL.
 */
function downsampleHistory(points) {
  if (!Array.isArray(points) || points.length <= 650) return points || [];
  const sorted = [...points].sort((a, b) => a.t - b.t);
  const now = sorted[sorted.length - 1].t;
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  const buckets = new Map();

  for (const pt of sorted) {
    const age = now - pt.t;
    let bucketKey;
    if (age <= 2 * DAY) {
      // Последние 48 часов: сохраняем каждую точку (почасово)
      bucketKey = `raw_${pt.t}`;
    } else if (age <= 7 * DAY) {
      // 2–7 дней: шаг 3 часа
      bucketKey = `3h_${Math.floor(pt.t / (3 * HOUR))}`;
    } else if (age <= 30 * DAY) {
      // 7–30 дней: шаг 12 часов
      bucketKey = `12h_${Math.floor(pt.t / (12 * HOUR))}`;
    } else if (age <= 365 * DAY) {
      // 1–12 месяцев: 1 точка в день
      bucketKey = `1d_${Math.floor(pt.t / DAY)}`;
    } else {
      // Старше года: 1 точка в 14 дней
      bucketKey = `14d_${Math.floor(pt.t / (14 * DAY))}`;
    }

    const prev = buckets.get(bucketKey);
    if (!prev) {
      buckets.set(bucketKey, { t: pt.t, p: pt.p, v: pt.v != null ? pt.v : null });
    } else {
      const mergedVol = (prev.v != null || pt.v != null) ? (prev.v || 0) + (pt.v || 0) : null;
      buckets.set(bucketKey, { t: pt.t, p: pt.p, v: mergedVol });
    }
  }

  return Array.from(buckets.values()).sort((a, b) => a.t - b.t);
}

/**
 * Основной запрос к новому публичному эндпоинту Steam QueryPriceHistory.
 * Возвращает { ok, status, points, sourceCurrency, detail }.
 */
async function fetchQueryPriceHistory(hashName, timeoutMs = 6000) {
  const qp = encodeURIComponent(JSON.stringify([730, hashName]));
  const url = `https://steamcommunity.com/market/actions?q=QueryPriceHistory&qp=${qp}`;
  const r = await fetch(url, {
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': 'https://steamcommunity.com/market/',
    },
  });

  if (!r.ok) {
    const errText = await r.text().catch(() => '');
    return { ok: false, status: r.status, points: [], detail: errText.slice(0, 180) };
  }

  const json = await r.json().catch(() => null);
  const inner =
    json && json.data && Array.isArray(json.data.prices)
      ? json.data
      : json && Array.isArray(json.prices)
        ? json
        : null;

  if (!inner || !inner.prices.length) {
    return { ok: false, status: 200, points: [], detail: 'Empty QueryPriceHistory response' };
  }

  const sourceCurrency = Number(inner.ecurrency) || 1;
  const maxFuture = Date.now() + 86400000;
  const points = inner.prices
    .map((row) => {
      const rawTime = Number(row && row.time);
      const t = rawTime > 1e12 ? rawTime : rawTime * 1000;
      const priceMajor = Number(row && (row.price_median != null ? row.price_median : row.price));
      const p = Math.round(priceMajor * 100);
      const rawVol = row && row.purchases != null ? row.purchases : row && row.volume;
      const v = rawVol != null && Number.isFinite(Number(rawVol)) ? Math.round(Number(rawVol)) : null;
      return { t, p, v };
    })
    .filter((pt) => Number.isFinite(pt.t) && pt.t > 1300000000000 && pt.t <= maxFuture && Number.isFinite(pt.p) && pt.p > 0);

  return { ok: points.length > 0, status: 200, points, sourceCurrency, detail: '' };
}

/**
 * Запасной запрос старого формата var line1=[...] на случай, если
 * для конкретного предмета или региона Steam отдаст legacy-страницу.
 */
async function fetchLegacyLine1(hashName, timeoutMs = 3000) {
  try {
    const target = `https://steamcommunity.com/market/listings/730/${encodeURIComponent(hashName)}`;
    const r = await fetch(target, {
      signal: AbortSignal.timeout(Math.max(800, timeoutMs)),
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (!r.ok) return { ok: false, status: r.status, points: [] };
    const html = await r.text();
    const pts = parseLine1Points(html) || [];
    return { ok: pts.length > 0, status: r.status, points: pts, sourceCurrency: 1 };
  } catch {
    return { ok: false, status: 0, points: [] };
  }
}

module.exports = async function handler(req, res) {
  if (handlePreflight(req, res)) return;

  if (req.method !== 'GET') {
    return res.status(405).json({ success: false, error: 'Use GET method' });
  }

  if (!checkRateLimit(req, 'steam_history', 25, 60000)) {
    return res.status(429).json({
      success: false,
      error: 'RATE_LIMITED',
      message: 'Забагато запитів історії. Зачекайте хвилину.',
    });
  }

  const hashName = sanitizeHashName(req.query && req.query.hashName);
  const targetCurrency = sanitizeCurrency((req.query && req.query.currency) || 1);
  const targetCode = CURRENCY_LABELS[targetCurrency] || 'USD';

  if (!hashName) {
    return res.status(400).json({
      success: false,
      error: 'MISSING_ITEM_NAME',
      message: 'Не вказано точну назву предмета (market_hash_name).',
    });
  }

  // Жёсткий общий бюджет времени (< 10с), чтобы не упираться в 504 FUNCTION_INVOCATION_TIMEOUT
  const startedAt = Date.now();
  const BUDGET_MS = 9500;
  const remainingMs = () => Math.max(0, BUDGET_MS - (Date.now() - startedAt));

  try {
    let source = 'steam_query_price_history';
    let result = await fetchQueryPriceHistory(hashName, Math.min(5500, Math.max(1500, remainingMs() - 2000)));

    // Если новый метод временно не сработал (и это не HTTP 429), пробуем legacy line1 в пределах бюджета
    if (!result.ok && result.status !== 429 && remainingMs() >= 2500) {
      const legacy = await fetchLegacyLine1(hashName, Math.min(3000, remainingMs() - 800));
      if (legacy.ok) {
        result = legacy;
        source = 'steam_line1';
      }
    }

    if (!result.ok) {
      if (result.status === 429) {
        return res.status(429).json({
          success: false,
          error: 'STEAM_RATE_LIMITED',
          message: 'Steam тимчасово обмежив IP сервера (HTTP 429). Зачекайте кілька хвилин або увімкніть власний Cloudflare Worker у Settings.',
          detail: result.detail,
        });
      }
      return res.status(502).json({
        success: false,
        error: 'STEAM_HISTORY_UNAVAILABLE',
        message: `Steam не повернув історію для "${hashName}" (HTTP ${result.status || 'ERR'}). Перевірте точність назви зі скобками якості.`,
        detail: result.detail,
      });
    }

    const totalRawPoints = result.points.length;
    let points = downsampleHistory(result.points);
    const sourceCurrency = result.sourceCurrency || 1;
    let currency = sourceCurrency;
    let converted = false;
    let fxRate = 1;
    let rateSource = null;
    let currencyMismatch = false;

    // Если Steam вернул историю в USD, а у пользователя выбрана UAH/EUR — конвертируем
    if (sourceCurrency === 1 && targetCurrency !== 1) {
      const fxBudget = remainingMs() - 800;
      const fx = fxBudget >= 900
        ? await fetchUsdRate(targetCurrency, hashName, Math.min(2800, fxBudget))
        : null;
      if (fx) {
        fxRate = Number(fx.rate.toFixed(4));
        rateSource = fx.rateSource;
        points = points
          .map((pt) => ({
            t: pt.t,
            p: Math.max(1, Math.round(pt.p * fx.rate)),
            v: pt.v,
          }))
          .filter((pt) => pt.p > 0);
        currency = targetCurrency;
        converted = true;
      } else {
        currencyMismatch = true;
      }
    }

    // Сохраняем сжатый ряд в PostgreSQL с жёстким таймаутом, чтобы холодный старт БД не вызвал 504
    const dbBudget = remainingMs() - 300;
    if (isDbConfigured() && points.length > 0 && dbBudget >= 800) {
      try {
        await runWithDeadline(async () => {
          await upsertItem({ hashName, category: detectCategory(hashName) });
          await insertSnapshotsBatch(hashName, currency, points.slice(-500), source);
        }, Math.min(2200, dbBudget), 'api_history_db_save');
      } catch (dbErr) {
        console.error('api/history db save error:', dbErr);
      }
    }

    return res.status(200).json({
      success: true,
      hashName,
      source,
      currency,
      currencyCode: CURRENCY_LABELS[currency] || targetCode,
      sourceCurrency,
      converted,
      currencyMismatch,
      fxRate,
      rateSource,
      totalRawPoints,
      pointCount: points.length,
      points,
    });
  } catch (err) {
    console.error('api/history error:', err);
    const isTimeout = Boolean(err && (err.name === 'AbortError' || err.name === 'TimeoutError'));
    return res.status(isTimeout ? 504 : 502).json({
      success: false,
      error: isTimeout ? 'STEAM_TIMEOUT' : 'STEAM_HISTORY_ERROR',
      message: isTimeout ? 'Таймаут запиту до Steam Market.' : 'Помилка завантаження історії Steam.',
      detail: err && err.message ? String(err.message).slice(0, 200) : undefined,
    });
  }
};
