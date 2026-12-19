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

async function fetchSteamHistoryFallback(hashName) {
  try {
    const target = `https://steamcommunity.com/market/listings/730/${encodeURIComponent(hashName)}`;
    const r = await fetch(target, {
      signal: AbortSignal.timeout(12000),
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (!r.ok) return [];
    const html = await r.text();
    const pts = parseLine1Points(html) || [];
    if (pts.length && isDbConfigured()) {
      try {
        await upsertItem({ hashName, category: detectCategory(hashName) });
        await insertSnapshotsBatch(hashName, 1, pts, 'steam_line1');
      } catch (dbErr) {
        console.error('ai-forecast steam history db save error:', dbErr);
      }
    }
    return pts;
  } catch {
    return [];
  }
}

function extractJsonText(gJson) {
  const parts =
    gJson &&
    gJson.candidates &&
    gJson.candidates[0] &&
    gJson.candidates[0].content &&
    Array.isArray(gJson.candidates[0].content.parts)
      ? gJson.candidates[0].content.parts
      : [];

  const nonThoughtParts = parts.filter(
    (p) => p && !p.thought && typeof p.text === 'string' && p.text.trim()
  );
  const chosen = nonThoughtParts.length
    ? nonThoughtParts[nonThoughtParts.length - 1].text
    : ((parts.find((p) => p && typeof p.text === 'string' && p.text.trim()) || {}).text || '');

  return chosen
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function parseJsonSafe(rawText) {
  try {
    return JSON.parse(rawText);
  } catch {
    const start = rawText.indexOf('{');
    const end = rawText.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(rawText.slice(start, end + 1));
    }
    throw new Error('Invalid JSON structure in Gemini response');
  }
}

function clampForecast(val, base, maxMultiplier = 3.0) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return base;
  const low = Math.max(0.01, base / maxMultiplier);
  const high = base * maxMultiplier;
  return Number(Math.min(high, Math.max(low, n)).toFixed(2));
}

function normalizeHorizon(raw, currentPrice, maxMultiplier) {
  const price = clampForecast(raw && raw.price, currentPrice, maxMultiplier);
  const low = clampForecast(raw && raw.rangeLow, Math.min(price, currentPrice), maxMultiplier);
  const high = clampForecast(raw && raw.rangeHigh, Math.max(price, currentPrice), maxMultiplier);
  const changePct = currentPrice > 0 ? Number((((price - currentPrice) / currentPrice) * 100).toFixed(2)) : 0;
  return {
    price,
    changePct,
    rangeLow: Number(Math.min(low, price).toFixed(2)),
    rangeHigh: Number(Math.max(high, price).toFixed(2)),
  };
}

module.exports = async function handler(req, res) {
  if (handlePreflight(req, res)) return;

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Use POST method' });
  }

  if (!checkRateLimit(req, 'ai_forecast', 12, 60000)) {
    return res.status(429).json({
      success: false,
      error: 'RATE_LIMITED',
      message: 'Забагато запитів до AI-аналітики. Зачекайте хвилину.',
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

  if (points.length < 3 && currency === 1) {
    const steamPts = await fetchSteamHistoryFallback(hashName);
    if (steamPts.length >= 3) {
      points = steamPts;
      source = 'steam_line1';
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
      message: `Недостатньо реальної історії цін для "${hashName}" (доступно точок: ${stats.pointCount}, потрібно щонайменше 3). Оновлюйте ціну або імпортуйте історію Steam (pricehistory / line1), щоб Gemini міг побудувати обґрунтований прогноз.`,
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
