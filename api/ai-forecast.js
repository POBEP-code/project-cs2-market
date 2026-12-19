'use strict';

const {
  handlePreflight,
  checkRateLimit,
  readJsonBody,
  sanitizeCurrency,
  sanitizeHashName,
  detectCategory,
  parseLine1Points,
} = require('./_lib/security');
const { isDbConfigured, getHistory, getLatestForecast, saveForecast, upsertItem, insertSnapshotsBatch } = require('./_lib/db');
const { analyzeSeries } = require('./_lib/stats');

const CURRENCY_LABELS = { 1: 'USD', 3: 'EUR', 18: 'UAH' };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

/**
 * Парсит строковую цену Steam (например "$28.30", "1 269,00 ₴", "0,15€")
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
 * Получает текущую цену предмета через priceoverview в указанной валюте.
 */
async function fetchOverviewCents(hashName, currency) {
  const url = `https://steamcommunity.com/market/priceoverview/?appid=730&currency=${currency}&market_hash_name=${encodeURIComponent(hashName)}`;
  const r = await fetch(url, {
    signal: AbortSignal.timeout(6000),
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
 * Получает курс конвертации USD → EUR/UAH через открытый FX API,
 * а при сбое — через отношение цен Steam priceoverview.
 */
async function fetchUsdRate(targetCurrency, hashName) {
  if (targetCurrency === 1) return { rate: 1, rateSource: 'native_usd' };
  const targetCode = CURRENCY_LABELS[targetCurrency];
  if (!targetCode) return null;

  try {
    const fxRes = await fetch('https://open.er-api.com/v6/latest/USD', {
      signal: AbortSignal.timeout(4000),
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
    console.warn('ai-forecast FX API fallback triggered:', err && err.message);
  }

  try {
    const [targetCents, usdCents] = await Promise.all([
      fetchOverviewCents(hashName, targetCurrency),
      fetchOverviewCents(hashName, 1),
    ]);
    if (targetCents && usdCents && usdCents > 0) {
      const rate = targetCents / usdCents;
      if (Number.isFinite(rate) && rate > 0.05 && rate < 1000) {
        return { rate, rateSource: 'steam_price_ratio' };
      }
    }
  } catch (err) {
    console.warn('ai-forecast Steam ratio FX fallback failed:', err && err.message);
  }

  return null;
}

/**
 * Агрегирует многолетнюю историю (5000+ точек), сохраняя высокую точность
 * для последних дней и компактный объём для анализа Gemini и записи в БД.
 */
function downsampleHistory(points) {
  if (!Array.isArray(points) || points.length <= 600) return points || [];
  const sorted = [...points].sort((a, b) => a.t - b.t);
  const now = sorted[sorted.length - 1].t;
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  const buckets = new Map();

  for (const pt of sorted) {
    const age = now - pt.t;
    let bucketKey;
    if (age <= 2 * DAY) bucketKey = `raw_${pt.t}`;
    else if (age <= 7 * DAY) bucketKey = `3h_${Math.floor(pt.t / (3 * HOUR))}`;
    else if (age <= 30 * DAY) bucketKey = `12h_${Math.floor(pt.t / (12 * HOUR))}`;
    else if (age <= 365 * DAY) bucketKey = `1d_${Math.floor(pt.t / DAY)}`;
    else bucketKey = `14d_${Math.floor(pt.t / (14 * DAY))}`;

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
 * Запрашивает историю продаж через новый публичный метод Steam QueryPriceHistory.
 */
async function fetchQueryPriceHistory(hashName) {
  const qp = encodeURIComponent(JSON.stringify([730, hashName]));
  const url = `https://steamcommunity.com/market/actions?q=QueryPriceHistory&qp=${qp}`;
  const r = await fetch(url, {
    signal: AbortSignal.timeout(12000),
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': 'https://steamcommunity.com/market/',
    },
  });
  if (!r.ok) return { ok: false, status: r.status, points: [], sourceCurrency: 1 };

  const json = await r.json().catch(() => null);
  const inner =
    json && json.data && Array.isArray(json.data.prices)
      ? json.data
      : json && Array.isArray(json.prices)
        ? json
        : null;
  if (!inner || !inner.prices.length) return { ok: false, status: 200, points: [], sourceCurrency: 1 };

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

  return { ok: points.length > 0, status: 200, points, sourceCurrency };
}

/**
 * Резервный парсер legacy-формата var line1=[...] на случай, если Steam
 * вернёт старую HTML-страницу для конкретного предмета.
 */
async function fetchLegacyLine1(hashName) {
  try {
    const target = `https://steamcommunity.com/market/listings/730/${encodeURIComponent(hashName)}`;
    const r = await fetch(target, {
      signal: AbortSignal.timeout(9000),
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (!r.ok) return { ok: false, status: r.status, points: [], sourceCurrency: 1 };
    const html = await r.text();
    const pts = parseLine1Points(html) || [];
    return { ok: pts.length > 0, status: r.status, points: pts, sourceCurrency: 1 };
  } catch {
    return { ok: false, status: 0, points: [], sourceCurrency: 1 };
  }
}

/**
 * Fallback загрузки реальной истории: QueryPriceHistory → legacy line1,
 * с автоконвертацией USD → targetCurrency и безопасной записью в PostgreSQL.
 */
async function fetchSteamHistoryFallback(hashName, targetCurrency = 1) {
  try {
    let source = 'steam_query_price_history';
    let result = await fetchQueryPriceHistory(hashName);

    if (!result.ok && result.status !== 429) {
      const legacy = await fetchLegacyLine1(hashName);
      if (legacy.ok) {
        result = legacy;
        source = 'steam_line1';
      }
    }

    if (!result.ok) {
      return { points: [], source, currencyMismatch: false };
    }

    let pts = downsampleHistory(result.points);
    const sourceCurrency = result.sourceCurrency || 1;
    let finalCurrency = sourceCurrency;

    // Не смешиваем USD-точки с EUR/UAH без реального курса конвертации
    if (sourceCurrency === 1 && targetCurrency !== 1) {
      const fx = await fetchUsdRate(targetCurrency, hashName);
      if (!fx) {
        return { points: [], source, currencyMismatch: true };
      }
      pts = pts
        .map((pt) => ({
          t: pt.t,
          p: Math.max(1, Math.round(pt.p * fx.rate)),
          v: pt.v,
        }))
        .filter((pt) => pt.p > 0);
      finalCurrency = targetCurrency;
    }

    if (pts.length && isDbConfigured() && finalCurrency === targetCurrency) {
      try {
        await upsertItem({ hashName, category: detectCategory(hashName) });
        await insertSnapshotsBatch(hashName, finalCurrency, pts.slice(-500), source);
      } catch (dbErr) {
        console.error('ai-forecast steam history db save error:', dbErr);
      }
    }

    return { points: pts, source, currencyMismatch: false };
  } catch {
    return { points: [], source: 'steam_query_price_history', currencyMismatch: false };
  }
}

function extractJsonText(gJson) {
  const parts =
    gJson &&
    gJson.candidates &&
  // 1. Gather REAL history points: DB -> client-verified cache -> Steam QueryPriceHistory fallback
  let source = 'db';
  let points = [];
  let currencyMismatch = false;
  if (isDbConfigured()) {
    try {
      points = (await getHistory({ hashName, currency, limit: 600 })) || [];
    } catch (dbErr) {
      console.error('ai-forecast history read error:', dbErr);
      points = [];
    }
  }

  if (Array.isArray(body.historyPoints) && body.historyPoints.length > 0) {
    const clientPts = body.historyPoints
      .slice(-400)
      .map((pt) => ({
        t: Number(pt && pt.t),
        p: Math.round(Number(pt && pt.p)),
        v: pt && pt.v != null && Number.isFinite(Number(pt.v)) ? Math.round(Number(pt.v)) : null,
      }))
      .filter((pt) => Number.isFinite(pt.t) && pt.t > 1300000000000 && pt.t <= Date.now() + 3600000 && Number.isFinite(pt.p) && pt.p > 0);

    // Merge DB + client real points without duplicates
    const map = new Map();
    for (const p of points) map.set(p.t, p);
    for (const p of clientPts) {
      if (!map.has(p.t)) {
        map.set(p.t, p);
        if (source === 'db' && points.length === 0) source = 'client_cache';
      }
    }
    points = Array.from(map.values()).sort((a, b) => a.t - b.t);
  }

  if (points.length < 3) {
    const fallback = await fetchSteamHistoryFallback(hashName, currency);
    currencyMismatch = Boolean(fallback.currencyMismatch);
    if (fallback.points.length >= 3) {
      const merged = new Map();
      for (const p of fallback.points) merged.set(p.t, p);
      for (const p of points) {
        if (!merged.has(p.t)) merged.set(p.t, p);
      }
      points = Array.from(merged.values()).sort((a, b) => a.t - b.t);
      source = fallback.source;
    }
  }

  const stats = analyzeSeries(points);

  // Strict honesty: refuse to hallucinate forecast when real data is insufficient
  if (!stats.sufficient) {
    return res.status(200).json({
      success: true,
      insufficientData: true,
      currencyMismatch,
      attribution: 'AI Forecast by Gemini',
      hashName,
      currency,
      pointCount: stats.pointCount,
      source,
      message: currencyMismatch
        ? `Не вдалося конвертувати історію Steam із USD у ${currencyCode} для "${hashName}". Спробуйте ще раз або тимчасово оберіть валюту USD ($).`
        : `Недостатньо реальної історії цін для "${hashName}" (доступно точок: ${stats.pointCount}, потрібно щонайменше 3). Оновлюйте ціну або натисніть «Завантажити історію зі Steam» (QueryPriceHistory), щоб Gemini міг побудувати обґрунтований прогноз.`,
    });
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const model = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();

  if (!apiKey) {
    return res.status(503).json({
      success: false,
      error: 'GEMINI_NOT_CONFIGURED',
      message: 'Змінна середовища GEMINI_API_KEY не налаштована на сервері Vercel. Додайте її в Project Settings → Environment Variables та виконайте Redeploy.',
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return res.status(400).json({ success: false, error: 'INVALID_JSON' });
  }

  const hashName = sanitizeHashName(body.hashName);
  const currency = sanitizeCurrency(body.currency || 1);
  const currencyCode = CURRENCY_LABELS[currency] || 'USD';
  const force = Boolean(body.force);
  const listingsCount = Number.isFinite(Number(body.sellListings)) ? Number(body.sellListings) : null;

  if (!hashName) {
    return res.status(400).json({ success: false, error: 'MISSING_ITEM_NAME', message: 'Не вказано назву предмета.' });
  }

  // Return cached DB forecast if fresh (< 30 min) and not forced
  if (!force && isDbConfigured()) {
    try {
      const cached = await getLatestForecast(hashName, currency, 30 * 60 * 1000);
      if (cached) {
        return res.status(200).json({ success: true, attribution: 'AI Forecast by Gemini', ...cached });
      }
    } catch (dbErr) {
      console.error('ai-forecast cache read error:', dbErr);
    }
  }

  // 1. Gather REAL history points: DB -> client-verified cache -> Steam line1 fallback
  let source = 'db';
  let points = [];
  if (isDbConfigured()) {
    try {
      points = (await getHistory({ hashName, currency, limit: 600 })) || [];
    } catch (dbErr) {
      console.error('ai-forecast history read error:', dbErr);
      points = [];
    }
  }

  if (Array.isArray(body.historyPoints) && body.historyPoints.length > 0) {
    const clientPts = body.historyPoints
      .slice(-400)
      .map((pt) => ({
        t: Number(pt && pt.t),
        p: Math.round(Number(pt && pt.p)),
        v: pt && pt.v != null && Number.isFinite(Number(pt.v)) ? Math.round(Number(pt.v)) : null,
      }))
      .filter((pt) => Number.isFinite(pt.t) && pt.t > 1300000000000 && pt.t <= Date.now() + 3600000 && Number.isFinite(pt.p) && pt.p > 0);

    // Merge DB + client real points without duplicates
    const map = new Map();
    for (const p of points) map.set(p.t, p);
    for (const p of clientPts) {
      if (!map.has(p.t)) {
        map.set(p.t, p);
        if (source === 'db' && points.length === 0) source = 'client_cache';
      }
    }
    points = Array.from(map.values()).sort((a, b) => a.t - b.t);
  }

  if (points.length < 3) {
    const steamHist = await fetchSteamHistoryFallback(hashName, currency);
    if (steamHist.points.length >= 3) {
      const merged = new Map();
      for (const p of steamHist.points) merged.set(p.t, p);
      for (const p of points) merged.set(p.t, p);
      points = Array.from(merged.values()).sort((a, b) => a.t - b.t);
      source = steamHist.source;
    }
  }

  const stats = analyzeSeries(points);

  // Strict honesty: refuse to hallucinate forecast when real data is insufficient
  if (!stats.sufficient) {
    return res.status(200).json({
      success: true,
      insufficientData: true,
      attribution: 'AI Forecast by Gemini',
      hashName,
      currency,
      pointCount: stats.pointCount,
      source,
      message: `Недостатньо реальної історії цін для "${hashName}" (доступно точок: ${stats.pointCount}, потрібно щонайменше 3). Оновлюйте ціну або завантажте історію Steam (QueryPriceHistory / JSON), щоб Gemini міг побудувати обґрунтований прогноз.`,
    });
  }

  const currentPrice = Number((stats.currentPriceCents / 100).toFixed(2));
  const summaryForGemini = {
    item: hashName,
    currency: currencyCode,
    dataSource: source,
    pointCount: stats.pointCount,
    historySpanDays: stats.spanDays,
    historySpanHours: stats.spanHours,
    currentPrice,
    startPrice: Number((stats.startPriceCents / 100).toFixed(2)),
    minPrice: Number((stats.minPriceCents / 100).toFixed(2)),
    maxPrice: Number((stats.maxPriceCents / 100).toFixed(2)),
    avgPrice: Number((stats.avgPriceCents / 100).toFixed(2)),
    smaShort: Number((stats.smaShortCents / 100).toFixed(2)),
    smaLong: Number((stats.smaLongCents / 100).toFixed(2)),
    totalChangePct: stats.totalChangePct,
    slopePctPerDay: stats.slopePctPerDay,
    stepVolatilityPct: stats.stepVolatilityPct,
    volatilityLevel: stats.volatilityLevel,
    computedDirection: stats.direction,
    change24hPct: stats.change24h ? stats.change24h.pct : null,
    change7dPct: stats.change7d ? stats.change7d.pct : null,
    change30dPct: stats.change30d ? stats.change30d.pct : null,
    avgVolume: stats.avgVolume,
    recentVolume: stats.recentVolume,
    currentActiveListings: listingsCount,
    recentSeries: stats.sampledSeries,
  };

  const systemPrompt = [
    'You are a quantitative CS2 Steam Community Market analyst.',
    'Analyze ONLY the provided real historical data and computed statistics. Do NOT invent external news, tournaments, Valve updates, or fake market figures.',
    'Be conservative and realistic: Steam CS2 prices typically revert toward mean with moderate drift unless volume and momentum strongly support movement.',
    'If the history span is short (< 7 days) or pointCount is small (< 15), MUST set confidence to "low" and explicitly mention the limited history in dataQualityNote and reasoning.',
    'Keep reasoning, riskFactors, and dataQualityNote concise, factual, and written strictly in natural Ukrainian.',
    'Never output negative or zero prices.',
  ].join(' ');

  const jsonTemplate = JSON.stringify({
    direction: 'up | down | sideways',
    confidence: 'low | medium | high',
    confidenceScore: 50,
    volatilityLevel: 'low | medium | high',
    forecast24h: { price: currentPrice, changePct: 0, rangeLow: currentPrice, rangeHigh: currentPrice },
    forecast7d: { price: currentPrice, changePct: 0, rangeLow: currentPrice, rangeHigh: currentPrice },
    forecast30d: { price: currentPrice, changePct: 0, rangeLow: currentPrice, rangeHigh: currentPrice },
    reasoning: 'Коротке фактологічне пояснення українською',
    riskFactors: ['Ризик 1 українською', 'Ризик 2 українською'],
    dataQualityNote: 'Оцінка повноти історії українською',
  });

  const userPrompt = `Проаналізуй реальні ринкові дані предмета CS2 та поверни ТІЛЬКИ валідний JSON (без markdown) точно за такою структурою:
${jsonTemplate}

Правила:
- direction: лише "up", "down" або "sideways"
- confidence та volatilityLevel: лише "low", "medium" або "high"
- confidenceScore: ціле число від 5 до 95
- усі ціни та rangeLow/rangeHigh: додатні числа > 0 у валюті ${currencyCode}
- reasoning, riskFactors (до 5 пунктів) та dataQualityNote: стисло, природною українською.

Дані:
${JSON.stringify(summaryForGemini)}`;

  const buildGeminiBody = (modelName) => {
    const generationConfig = {
      temperature: 0.25,
      responseMimeType: 'application/json',
    };

    // Minimize thinking latency on Gemini 3/4 models (never mix with thinkingBudget)
    if (/^gemini-(3|4)/i.test(modelName)) {
      generationConfig.thinkingConfig = {
        thinkingLevel: /flash-lite/i.test(modelName) ? 'MINIMAL' : 'LOW',
      };
    }

    return {
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: userPrompt }],
        },
      ],
      generationConfig,
    };
  };

  try {
    const fallbackModel = model === 'gemini-3.5-flash-lite' ? 'gemini-3.6-flash' : 'gemini-3.5-flash-lite';
    const modelsToTry = [model, fallbackModel];

    let parsed = null;
    let usedModel = model;
    let lastError = null;

    for (let i = 0; i < modelsToTry.length; i++) {
      const candidate = modelsToTry[i];
      const timeoutMs = i === 0 ? 20000 : 18000;
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidate)}:generateContent`;

      try {
        const gRes = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify(buildGeminiBody(candidate)),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (gRes.status === 429) {
          lastError = {
            status: 429,
            body: {
              success: false,
              error: 'GEMINI_RATE_LIMITED',
              message: 'Досягнуто ліміту запитів Google Gemini API (429). Зачекайте та повторіть спробу.',
            },
          };
          continue;
        }

        if (!gRes.ok) {
          const errText = await gRes.text().catch(() => '');
          const errObj = {
            status: 502,
            body: {
              success: false,
              error: 'GEMINI_API_ERROR',
              message: `Помилка Google Gemini API (HTTP ${gRes.status}) для ${candidate}. Перевірте GEMINI_API_KEY та GEMINI_MODEL.`,
              detail: errText.slice(0, 200),
            },
          };
          if (gRes.status === 401 || gRes.status === 403 || errText.includes('API_KEY_INVALID')) {
            return res.status(errObj.status).json(errObj.body);
          }
          lastError = errObj;
          continue;
        }

        const gJson = await gRes.json();
        const rawText = extractJsonText(gJson);
        if (!rawText) {
          lastError = {
            status: 502,
            body: {
              success: false,
              error: 'GEMINI_EMPTY_RESPONSE',
              message: 'Gemini API повернув порожню відповідь.',
            },
          };
          continue;
        }

        parsed = parseJsonSafe(rawText);
        usedModel = candidate;
        break;
      } catch (attemptErr) {
        console.error(`ai-forecast attempt (${candidate}) error:`, attemptErr);
        const isTimeout = Boolean(attemptErr && (attemptErr.name === 'AbortError' || attemptErr.name === 'TimeoutError'));
        lastError = {
          status: isTimeout ? 504 : 502,
          body: {
            success: false,
            error: isTimeout ? 'GEMINI_TIMEOUT' : 'GEMINI_PARSE_OR_NET_ERROR',
            message: isTimeout ? `Таймаут відповіді Gemini API (${candidate}).` : 'Не вдалося обробити відповідь Gemini API.',
            detail: attemptErr && attemptErr.message ? String(attemptErr.message).slice(0, 220) : undefined,
          },
        };
      }
    }

    if (!parsed) {
      const finalErr = lastError || {
        status: 502,
        body: { success: false, error: 'GEMINI_FAILED', message: 'Не вдалося отримати відповідь від Gemini API.' },
      };
      return res.status(finalErr.status).json(finalErr.body);
    }

    const now = Date.now();

    // Enforce low confidence automatically when real history span/depth is limited
    let confidence = ['low', 'medium', 'high'].includes(parsed.confidence) ? parsed.confidence : 'low';
    let confidenceScore = Math.max(5, Math.min(95, parseInt(parsed.confidenceScore, 10) || 40));
    if (stats.pointCount < 10 || stats.spanDays < 3) {
      confidence = 'low';
      confidenceScore = Math.min(confidenceScore, 38);
    }

    const f24 = normalizeHorizon(parsed.forecast24h, currentPrice, 1.35);
    const f7 = normalizeHorizon(parsed.forecast7d, currentPrice, 1.75);
    const f30 = normalizeHorizon(parsed.forecast30d, currentPrice, 2.5);

    const payload = {
      insufficientData: false,
      hashName,
      currency,
      currencyCode,
      currentPrice,
      currentPriceCents: stats.currentPriceCents,
      direction: ['up', 'down', 'sideways'].includes(parsed.direction) ? parsed.direction : stats.direction,
      confidence,
      confidenceScore,
      volatilityLevel: ['low', 'medium', 'high'].includes(parsed.volatilityLevel) ? parsed.volatilityLevel : stats.volatilityLevel,
      stepVolatilityPct: stats.stepVolatilityPct,
      pointCount: stats.pointCount,
      spanDays: stats.spanDays,
      source,
      forecast24h: { ...f24, targetTs: now + 24 * 3600 * 1000 },
      forecast7d: { ...f7, targetTs: now + 7 * 24 * 3600 * 1000 },
      forecast30d: { ...f30, targetTs: now + 30 * 24 * 3600 * 1000 },
      reasoning: String(parsed.reasoning || '').slice(0, 900),
      riskFactors: Array.isArray(parsed.riskFactors) ? parsed.riskFactors.slice(0, 5).map((s) => String(s).slice(0, 220)) : [],
      dataQualityNote: String(parsed.dataQualityNote || '').slice(0, 350),
      statsSnapshot: {
        minPrice: Number((stats.minPriceCents / 100).toFixed(2)),
        maxPrice: Number((stats.maxPriceCents / 100).toFixed(2)),
        avgPrice: Number((stats.avgPriceCents / 100).toFixed(2)),
        slopePctPerDay: stats.slopePctPerDay,
        avgVolume: stats.avgVolume,
        recentVolume: stats.recentVolume,
      },
      model: usedModel,
      cached: false,
      generatedAt: now,
    };

    if (isDbConfigured()) {
      try {
        await saveForecast({ hashName, currency, model: usedModel, currentPriceCents: stats.currentPriceCents, payload });
      } catch (dbErr) {
        console.error('ai-forecast saveForecast error:', dbErr);
      }
    }

    return res.status(200).json({
      success: true,
      attribution: 'AI Forecast by Gemini',
      ...payload,
    });
  } catch (err) {
    console.error('ai-forecast error:', err);
    const isTimeout = Boolean(err && (err.name === 'AbortError' || err.name === 'TimeoutError'));
    return res.status(isTimeout ? 504 : 502).json({
      success: false,
      error: isTimeout ? 'GEMINI_TIMEOUT' : 'GEMINI_PARSE_OR_NET_ERROR',
      message: isTimeout ? 'Таймаут відповіді Gemini API.' : 'Не вдалося обробити відповідь Gemini API.',
      detail: err && err.message ? String(err.message).slice(0, 220) : undefined,
    });
  }
};