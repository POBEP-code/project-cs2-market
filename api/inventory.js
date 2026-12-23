'use strict';

// ============================================================
// CS2 Market Tracker — /api/inventory
// Завантажує публічний інвентар CS2 (730/2) авторизованого
// користувача Steam із захистом від хибного INVENTORY_PRIVATE,
// відкатом параметра count (500 → 75), кешуванням у пам'яті,
// таймаутами на запити до БД та детальною діагностикою в логах.
// ============================================================

const {
  handlePreflight,
  checkRateLimit,
  sanitizeCurrency,
  detectCategory,
  parseSteamPriceToCents,
} = require('./_lib/security');
const { verifySession } = require('./_lib/session');
const { isDbConfigured, getLatestPricesMap, upsertItem, insertSnapshot } = require('./_lib/db');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const STEAM_ID64_RE = /^7656119\d{10}$/;

// Кеш сирого згрупованого інвентарю на "теплому" інстансі Vercel (без прив'язки до валюти)
const CACHE_TTL_MS = 2 * 60 * 1000;      // 2 хв свіжий кеш
const STALE_TTL_MS = 20 * 60 * 1000;     // 20 хв резервний кеш при 429/блокуванні Steam
const MAX_CACHE_ENTRIES = 100;

if (!globalThis.__cs2InventoryRawCache) {
  globalThis.__cs2InventoryRawCache = new Map();
}
const rawInventoryCache = globalThis.__cs2InventoryRawCache;

/**
 * Обмежує час очікування будь-якого Promise (наприклад, холодного старту PostgreSQL),
 * щоб функція завжди повертала JSON замість сторінки Vercel 504.
 */
function runWithDeadline(fn, ms, label = 'operation') {
  let timer = null;
  const work = Promise.resolve().then(fn);
  work.catch((err) => console.warn(`[inventory] ${label} late error:`, err && err.message));
  return Promise.race([
    work,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), Math.max(100, ms));
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Коротка пауза між сторінками пагінації або live-запитами цін,
 * щоб зменшити ризик HTTP 429 від Steam.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Зберігає сирий інвентар у пам'яті інстансу з обмеженням розміру Map.
 */
function setRawCache(steamId, payload) {
  if (rawInventoryCache.has(steamId)) {
    rawInventoryCache.delete(steamId);
  } else if (rawInventoryCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = rawInventoryCache.keys().next().value;
    if (oldestKey !== undefined) rawInventoryCache.delete(oldestKey);
  }
  rawInventoryCache.set(steamId, payload);
}

/**
 * Клонує масив предметів із кешу, щоб підстановка цін у різних валютах
 * не мутувала спільний об'єкт кешу.
 */
function cloneItems(items) {
  return (items || []).map((it) => ({
    ...it,
    rarity: it.rarity ? { ...it.rarity } : null,
  }));
}

/**
 * Витягує рідкість предмета з тегів опису Steam.
 */
function extractRarity(tags) {
  if (!Array.isArray(tags)) return null;
  const r = tags.find((t) => t && t.category === 'Rarity');
  if (!r) return null;
  return {
    name: r.localized_tag_name || r.internal_name || '',
    color: r.color ? `#${String(r.color).replace(/^#/, '')}` : null,
  };
}

/**
 * Визначає стан зносу (Wear/Exterior) із назви market_hash_name або тегів Steam.
 */
function extractWear(tags, hashName) {
  const m = String(hashName || '').match(/\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)$/);
  if (m) return m[1];
  if (!Array.isArray(tags)) return null;
  const w = tags.find((t) => t && t.category === 'Exterior');
  return w ? (w.localized_tag_name || null) : null;
}

/**
 * Формує типізовану помилку з діагностичними полями для відповіді API та логів Vercel.
 */
function createInventoryError(code, status, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.httpStatus = status;
  err.steamStatus = extra.steamStatus != null ? extra.steamStatus : null;
  err.reason = extra.reason || code;
  err.detail = extra.detail ? String(extra.detail).slice(0, 220) : '';
  err.canRetry = Boolean(extra.canRetry);
  return err;
}

/**
 * Приводить короткий фрагмент відповіді Steam до однорядкового безпечного тексту для логів.
 */
function makeSnippet(text) {
  return String(text || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

/**
 * Перевіряє, чи повернув Steam HTML-сторінку (блокування WAF/Akamai/капча) замість JSON.
 */
function isHtmlResponse(contentType, text) {
  return /text\/html/i.test(String(contentType || '')) || /^\s*<!doctype|^\s*<html/i.test(String(text || ''));
}

/**
 * Завантажує одну сторінку інвентарю CS2 зі Steam Community.
 * Розділяє реальну приватність (403/null), обмеження швидкості (429) та
 * блокування IP дата-центру Vercel (HTML / Access Denied / помилка парсингу).
 */
async function fetchInventoryPage(steamId, options = {}) {
  const startAssetId = options.startAssetId || null;
  const count = options.count || 500;
  const timeoutMs = Math.max(2000, Math.min(9000, options.timeoutMs || 7000));
  const useFullHeaders = options.useFullHeaders !== false;

  const params = new URLSearchParams({
    l: 'english',
    count: String(count),
  });
  if (startAssetId) {
    params.set('start_assetid', String(startAssetId));
  }

  const url = `https://steamcommunity.com/inventory/${steamId}/730/2?${params.toString()}`;
  const headers = {
    'User-Agent': UA,
    'Accept': useFullHeaders ? '*/*' : 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': `https://steamcommunity.com/profiles/${steamId}/inventory/`,
  };
  if (useFullHeaders) {
    headers['X-Requested-With'] = 'XMLHttpRequest';
    headers['Sec-Fetch-Dest'] = 'empty';
    headers['Sec-Fetch-Mode'] = 'cors';
    headers['Sec-Fetch-Site'] = 'same-origin';
  }

  let r;
  try {
    r = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers,
    });
  } catch (netErr) {
    const isTimeout = Boolean(netErr && (netErr.name === 'AbortError' || netErr.name === 'TimeoutError'));
    console.warn(`[inventory] Steam ${isTimeout ? 'timeout' : 'network error'} for ${steamId} (count=${count}):`, netErr && netErr.message);
    throw createInventoryError(
      isTimeout ? 'STEAM_TIMEOUT' : 'STEAM_UNAVAILABLE',
      isTimeout ? 504 : 502,
      isTimeout
        ? `Таймаут відповіді Steam під час завантаження інвентарю (count=${count}). Спробуйте ще раз.`
        : 'Не вдалося з’єднатися зі Steam Community. Спробуйте ще раз за хвилину.',
      { reason: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR', detail: netErr && netErr.message }
    );
  }

  const contentType = r.headers.get('content-type') || '';
  const text = await r.text();
  const snippet = makeSnippet(text);
  const htmlLike = isHtmlResponse(contentType, text);

  // HTTP 429 — тимчасове обмеження частоти запитів (повторювати одразу не можна)
  if (r.status === 429) {
    console.warn(`[inventory] Steam HTTP 429 rate limit for ${steamId} (count=${count}, ct=${contentType})`);
    throw createInventoryError(
      'RATE_LIMITED',
      429,
      'Steam тимчасово обмежив запити з IP сервера (HTTP 429). Зачекайте 5–15 хвилин і оновіть інвентар.',
      { steamStatus: 429, reason: 'STEAM_429', detail: snippet }
    );
  }

  // HTTP 400 — часто пов'язаний із розміром count або параметрами пагінації
  if (r.status === 400) {
    console.warn(`[inventory] Steam HTTP 400 for ${steamId} (count=${count}, ct=${contentType}): ${snippet}`);
    throw createInventoryError(
      'STEAM_UNAVAILABLE',
      502,
      `Steam відхилив параметри запиту інвентарю (HTTP 400, count=${count}).`,
      { steamStatus: 400, reason: 'STEAM_400', detail: snippet, canRetry: true }
    );
  }

  // HTTP 403 — або приватний інвентар, або блокування IP дата-центру Vercel (Akamai/Steam WAF)
  if (r.status === 403) {
    const isEdgeBlock = htmlLike || /access denied|forbidden|akamai|reference #/i.test(text);
    console.warn(
      `[inventory] Steam HTTP 403 (${isEdgeBlock ? 'edge_block' : 'possible_private'}) for ${steamId} (count=${count}, ct=${contentType}): ${snippet}`
    );
    if (isEdgeBlock) {
      throw createInventoryError(
        'STEAM_BLOCKED',
        502,
        'Steam заблокував запит із серверного IP Vercel (HTTP 403 / Access Denied), навіть якщо інвентар відкритий у звичайному браузері. Спробуйте пізніше або перевірте Runtime Logs у Vercel.',
        { steamStatus: 403, reason: 'STEAM_403_BLOCKED', detail: snippet, canRetry: true }
      );
    }
    throw createInventoryError(
      'INVENTORY_PRIVATE',
      403,
      'Steam повернув HTTP 403. Якщо інвентар точно відкритий у режимі Інкогніто, це означає тимчасове блокування серверного IP Vercel з боку Steam — деталі записані в Runtime Logs Vercel.',
      { steamStatus: 403, reason: 'STEAM_403_EMPTY_OR_PRIVATE', detail: snippet, canRetry: true }
    );
  }

  // HTTP 401 — не помилка приватності профілю, а збій авторизації/проксі на стороні Steam
  if (r.status === 401) {
    console.warn(`[inventory] Steam HTTP 401 for ${steamId} (ct=${contentType}): ${snippet}`);
    throw createInventoryError(
      'STEAM_UNAVAILABLE',
      502,
      'Steam повернув HTTP 401 під час читання публічного інвентарю. Спробуйте пізніше.',
      { steamStatus: 401, reason: 'STEAM_401', detail: snippet }
    );
  }

  // Будь-які інші помилки HTTP (5xx тощо)
  if (!r.ok) {
    console.warn(`[inventory] Steam HTTP ${r.status} for ${steamId} (count=${count}, ct=${contentType}): ${snippet}`);
    throw createInventoryError(
      'STEAM_UNAVAILABLE',
      502,
      `Steam повернув помилку HTTP ${r.status} під час запиту інвентарю.`,
      { steamStatus: r.status, reason: `STEAM_HTTP_${r.status}`, detail: snippet }
    );
  }

  // HTTP 200, але повернувся не JSON (наприклад HTML-заглушка або капча)
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    console.warn(`[inventory] Steam non-JSON (HTTP ${r.status}, ct=${contentType}) for ${steamId}: ${snippet}`);
    throw createInventoryError(
      htmlLike ? 'STEAM_BLOCKED' : 'STEAM_UNAVAILABLE',
      502,
      `Steam повернув ${htmlLike ? 'HTML-сторінку замість JSON' : 'некоректний не-JSON'} (HTTP ${r.status}). Імовірне обмеження серверного IP Vercel.`,
      { steamStatus: r.status, reason: htmlLike ? 'STEAM_HTML_INSTEAD_OF_JSON' : 'STEAM_INVALID_JSON', detail: snippet, canRetry: true }
    );
  }

  // Steam повернув буквальний null (буває як для приватного профілю, так і при тротлінгу дата-центру)
  if (json === null) {
    console.warn(`[inventory] Steam returned literal null (HTTP ${r.status}, count=${count}) for ${steamId}`);
    throw createInventoryError(
      'INVENTORY_PRIVATE',
      403,
      'Steam повернув порожню відповідь (null, HTTP 200). Якщо в режимі Інкогніто інвентар відкритий, Steam тимчасово обмежив запит із IP Vercel (спробуйте через кілька хвилин або перевірте Runtime Logs).',
      { steamStatus: r.status, reason: 'STEAM_LITERAL_NULL', detail: 'Steam returned literal JSON null', canRetry: true }
    );
  }

  // Steam явно повернув success: 0
  if (json.success === 0) {
    const steamMsg = json.Error ? String(json.Error).slice(0, 140) : '';
    console.warn(`[inventory] Steam success=0 (HTTP ${r.status}) for ${steamId}: ${steamMsg || snippet}`);
    throw createInventoryError(
      'STEAM_UNAVAILABLE',
      502,
      `Steam повернув success: 0${steamMsg ? ` (${steamMsg})` : ''}. Спробуйте оновити інвентар за хвилину.`,
      { steamStatus: r.status, reason: 'STEAM_SUCCESS_ZERO', detail: steamMsg || snippet }
    );
  }

  return json;
}

/**
 * Додає одну завантажену сторінку інвентарю Steam у словник згрупованих предметів.
 */
function mergeInventoryPage(grouped, data) {
  const assets = Array.isArray(data && data.assets) ? data.assets : [];
  const descriptions = Array.isArray(data && data.descriptions) ? data.descriptions : [];

  const descMap = new Map();
  const descByClassFallback = new Map();
  for (const d of descriptions) {
    if (!d || d.classid == null) continue;
    const cid = String(d.classid);
    const iid = String(d.instanceid != null ? d.instanceid : '0');
    descMap.set(`${cid}_${iid}`, d);
    if (!descByClassFallback.has(cid)) {
      descByClassFallback.set(cid, d);
    }
  }

  let addedAssets = 0;
  for (const asset of assets) {
    if (!asset || asset.classid == null) continue;
    const cid = String(asset.classid);
    const iid = String(asset.instanceid != null ? asset.instanceid : '0');
    const desc = descMap.get(`${cid}_${iid}`) || descMap.get(`${cid}_0`) || descByClassFallback.get(cid);
    if (!desc) continue;

    const hashName = desc.market_hash_name || desc.name;
    if (!hashName) continue;

    const amount = Math.max(1, parseInt(asset.amount, 10) || 1);
    addedAssets += amount;

    if (!grouped.has(hashName)) {
      grouped.set(hashName, {
        hashName,
        name: desc.name || hashName,
        iconUrl: desc.icon_url || '',
        type: desc.type || '',
        category: detectCategory(hashName, desc.type || ''),
        rarity: extractRarity(desc.tags),
        wear: extractWear(desc.tags, hashName),
        marketable: Number(desc.marketable) === 1,
        tradable: Number(desc.tradable) === 1,
        quantity: 0,
        unitPriceCents: null,
        totalValueCents: null,
        priceUpdatedAt: null,
        priceSource: null,
      });
    }

    const entry = grouped.get(hashName);
    entry.quantity += amount;
    if (!entry.iconUrl && desc.icon_url) {
      entry.iconUrl = desc.icon_url;
    }
  }

  return addedAssets;
}

/**
 * Завантажує всі сторінки публічного інвентарю CS2 в межах загального бюджету часу.
 * На першій сторінці пробує count=500 з браузерними заголовками, а при 400/403/null —
 * один раз відкочується на count=75 (як робить сам вебінтерфейс Steam).
 */
async function fetchFullInventory(steamId, remainingMs) {
  const attempts = [
    { count: 500, useFullHeaders: true },
    { count: 75, useFullHeaders: false },
  ];

  let firstPage = null;
  let activeProfile = attempts[0];
  let lastErr = null;

  for (let i = 0; i < attempts.length; i++) {
    const profile = attempts[i];
    const left = remainingMs();
    if (i > 0 && left < 4500) break;

    const timeoutMs = i === 0
      ? Math.min(7000, Math.max(2500, left - 4000))
      : Math.min(6000, Math.max(2500, left - 2000));

    try {
      firstPage = await fetchInventoryPage(steamId, {
        startAssetId: null,
        count: profile.count,
        timeoutMs,
        useFullHeaders: profile.useFullHeaders,
      });
      activeProfile = profile;
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (!err.canRetry || err.code === 'RATE_LIMITED') {
        throw err;
      }
      console.warn(`[inventory] First page failed (${err.reason}), trying fallback profile...`);
    }
  }

  if (!firstPage) {
    throw lastErr || createInventoryError('STEAM_UNAVAILABLE', 502, 'Не вдалося завантажити інвентар зі Steam.');
  }

  const grouped = new Map();
  let totalAssets = mergeInventoryPage(grouped, firstPage);
  let lastAssetId = firstPage.more_items ? (firstPage.last_assetid || null) : null;
  let partial = false;
  let pageCount = 1;
  const steamTotalCount = Number.isFinite(Number(firstPage.total_inventory_count))
    ? Number(firstPage.total_inventory_count)
    : null;

  const maxPages = activeProfile.count <= 100 ? 12 : 6;

  while (lastAssetId && pageCount < maxPages) {
    if (remainingMs() < 3500) {
      partial = true;
      break;
    }
    await sleep(200);
    try {
      const pageData = await fetchInventoryPage(steamId, {
        startAssetId: lastAssetId,
        count: activeProfile.count,
        timeoutMs: Math.min(5500, Math.max(2200, remainingMs() - 1800)),
        useFullHeaders: activeProfile.useFullHeaders,
      });
      totalAssets += mergeInventoryPage(grouped, pageData);
      pageCount++;

      const nextAssetId = pageData.more_items ? (pageData.last_assetid || null) : null;
      if (!nextAssetId || nextAssetId === lastAssetId) {
        lastAssetId = null;
      } else {
        lastAssetId = nextAssetId;
      }
    } catch (pageErr) {
      // Якщо перша сторінка вже успішно завантажена — віддаємо часткові дані замість повної помилки
      console.warn(`[inventory] Pagination stopped on page ${pageCount + 1} for ${steamId}:`, pageErr && pageErr.message);
      partial = true;
      break;
    }
  }

  if (lastAssetId) {
    partial = true;
  }

  const items = Array.from(grouped.values());
  return {
    items,
    totalAssets,
    uniqueItems: items.length,
    partial,
    steamTotalCount,
    pageCount,
    activeCount: activeProfile.count,
    fetchedAt: Date.now(),
  };
}

/**
 * Безпечно читає запис ціни з результату getLatestPricesMap,
 * підтримуючи як Map, так і звичайний об'єкт, і різні імена полів.
 */
function readDbPriceEntry(dbPrices, hashName) {
  if (!dbPrices) return null;
  const raw = dbPrices instanceof Map ? dbPrices.get(hashName) : dbPrices[hashName];
  if (raw == null) return null;

  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return { priceCents: Math.round(raw), updatedAt: null };
  }

  if (typeof raw === 'object') {
    const centsRaw = raw.priceCents != null ? raw.priceCents : (raw.price_cents != null ? raw.price_cents : raw.price);
    const cents = Number(centsRaw);
    if (!Number.isFinite(cents) || cents <= 0) return null;

    const tsRaw = raw.updatedAt != null ? raw.updatedAt : (raw.recordedAt != null ? raw.recordedAt : raw.recorded_at);
    let updatedAt = null;
    if (tsRaw != null) {
      const numTs = Number(tsRaw);
      if (Number.isFinite(numTs) && numTs > 0) {
        updatedAt = numTs > 1e12 ? numTs : numTs * 1000;
      } else {
        const parsedTs = Date.parse(String(tsRaw));
        if (Number.isFinite(parsedTs)) updatedAt = parsedTs;
      }
    }
    return { priceCents: Math.round(cents), updatedAt };
  }

  return null;
}

/**
 * Отримує живу ціну одного предмета зі Steam Market (використовується лише при enrichPrices=1).
 */
async function fetchLivePriceCents(hashName, currency, timeoutMs = 4500) {
  const url = `https://steamcommunity.com/market/priceoverview/?appid=730&currency=${currency}&market_hash_name=${encodeURIComponent(hashName)}`;
  const r = await fetch(url, {
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': 'https://steamcommunity.com/market/',
    },
  });
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  if (!d || !d.success) return null;
  const cents = parseSteamPriceToCents(d.lowest_price || d.median_price);
  const volume = d.volume ? parseInt(String(d.volume).replace(/\D/g, ''), 10) : null;
  if (!cents) return null;
  return { priceCents: cents, volume: Number.isFinite(volume) ? volume : null };
}

/**
 * Безпечний виклик insertSnapshot із сумісністю з обома стилями сигнатур у _lib/db.js.
 */
async function safeInsertSnapshot(hashName, currency, priceCents, volume, source, timeoutMs) {
  if (typeof insertSnapshot !== 'function' || !isDbConfigured()) return;
  await runWithDeadline(async () => {
    if (insertSnapshot.length >= 2) {
      await insertSnapshot(hashName, currency, priceCents, volume, source);
    } else {
      await insertSnapshot({ hashName, currency, priceCents, volume, source });
    }
  }, timeoutMs, 'inventory_insert_snapshot');
}

/**
 * Помірно оновлює довідник items у БД (макс. 15 предметів, по 3 паралельно),
 * щоб не перевантажити пул з'єднань Neon PostgreSQL на великих інвентарях.
 */
async function syncItemsToDbLimited(items, remainingMs) {
  if (!isDbConfigured() || typeof upsertItem !== 'function') return;
  const targets = items.filter((it) => it && it.marketable).slice(0, 15);
  if (!targets.length || remainingMs() < 2200) return;

  try {
    await runWithDeadline(async () => {
      const concurrency = 3;
      for (let i = 0; i < targets.length; i += concurrency) {
        if (remainingMs() < 1000) break;
        const chunk = targets.slice(i, i + concurrency);
        await Promise.allSettled(
          chunk.map((it) =>
            upsertItem({
              hashName: it.hashName,
              iconUrl: it.iconUrl || null,
              category: it.category,
            })
          )
        );
      }
    }, Math.min(1800, remainingMs() - 400), 'inventory_upsert_items');
  } catch (dbErr) {
    console.warn('[inventory] upsertItem batch warning:', dbErr && dbErr.message);
  }
}

module.exports = async function handler(req, res) {
  try {
    // Забороняємо кешування приватних сесійних відповідей на рівні CDN/браузера
    res.setHeader('Cache-Control', 'no-store');

    if (handlePreflight(req, res)) return;

    if (req.method !== 'GET') {
      return res.status(405).json({ success: false, error: 'Use GET method' });
    }

    const session = verifySession(req);
    if (!session) {
      return res.status(401).json({
        success: false,
        error: 'NOT_AUTHENTICATED',
        message: 'Спочатку підключіть свій акаунт Steam через кнопку «Connect Steam».',
      });
    }

    const steamId = String(session.steamId || '').trim();
    if (!STEAM_ID64_RE.test(steamId)) {
      console.warn('[inventory] Invalid steamId in session:', steamId);
      return res.status(400).json({
        success: false,
        error: 'INVALID_STEAM_ID',
        message: 'У сесії знайдено некоректний SteamID64. Перепідключіть Steam-акаунт.',
      });
    }

    if (!checkRateLimit(req, 'inventory', 15, 60000)) {
      return res.status(429).json({
        success: false,
        error: 'RATE_LIMITED',
        message: 'Забагато оновлень інвентарю. Зачекайте хвилину та спробуйте знову.',
      });
    }

    const currency = sanitizeCurrency((req.query && req.query.currency) || 1);
    const enrichLive = Boolean(req.query && req.query.enrichPrices === '1');
    const forceRefresh = Boolean(req.query && req.query.force === '1');

    // Жорсткий загальний бюджет (< 20 с клієнтського таймауту в index.html)
    const startedAt = Date.now();
    const BUDGET_MS = 16000;
    const remainingMs = () => Math.max(0, BUDGET_MS - (Date.now() - startedAt));

    const cachedEntry = rawInventoryCache.get(steamId) || null;
    const cacheAge = cachedEntry ? (Date.now() - cachedEntry.fetchedAt) : Infinity;

    let rawData = null;
    let fromCache = false;
    let isStale = false;
    let warning = null;

    if (cachedEntry && !forceRefresh && !enrichLive && cacheAge < CACHE_TTL_MS) {
      rawData = cachedEntry;
      fromCache = true;
    } else {
      try {
        rawData = await fetchFullInventory(steamId, remainingMs);
        setRawCache(steamId, rawData);
        if (rawData.partial) {
          warning = `Показано частину інвентарю (${rawData.totalAssets}${rawData.steamTotalCount ? ` з ${rawData.steamTotalCount}` : ''} шт.) через ліміт часу сервера.`;
        }
      } catch (steamErr) {
        // Якщо Steam тимчасово відмовив, але є свіжий/недавній резервний кеш — віддаємо його з попередженням
        if (cachedEntry && cacheAge < STALE_TTL_MS) {
          console.warn(`[inventory] Serving stale cache for ${steamId} (age=${Math.round(cacheAge / 1000)}s) due to ${steamErr.reason}`);
          rawData = cachedEntry;
          fromCache = true;
          isStale = true;
          warning = `Показано збережену копію інвентарю (Steam відповів: ${steamErr.reason || steamErr.code}).`;
        } else {
          return res.status(steamErr.httpStatus || 502).json({
            success: false,
            error: steamErr.code || 'STEAM_UNAVAILABLE',
            reason: steamErr.reason || null,
            httpStatus: steamErr.steamStatus != null ? steamErr.steamStatus : null,
            message: steamErr.message || 'Не вдалося завантажити інвентар зі Steam.',
            detail: steamErr.detail || undefined,
          });
        }
      }
    }

    const items = cloneItems(rawData.items);

    // 1. Підтягуємо останні відомі ціни з PostgreSQL (з таймаутом проти 504)
    if (isDbConfigured() && items.length > 0 && remainingMs() >= 1500) {
      const marketableNames = items.filter((it) => it.marketable).map((it) => it.hashName);
      if (marketableNames.length > 0) {
        try {
          const dbPrices = await runWithDeadline(
            () => getLatestPricesMap(marketableNames, currency),
            Math.min(2500, remainingMs() - 800),
            'inventory_db_prices'
          );
          for (const it of items) {
            const entry = readDbPriceEntry(dbPrices, it.hashName);
            if (entry) {
              it.unitPriceCents = entry.priceCents;
              it.totalValueCents = entry.priceCents * it.quantity;
              it.priceUpdatedAt = entry.updatedAt;
              it.priceSource = 'db';
            }
          }
        } catch (dbErr) {
          console.warn('[inventory] getLatestPricesMap error:', dbErr && dbErr.message);
        }
      }
    }

    // 2. Опціональне довантаження живих цін (якщо передано ?enrichPrices=1)
    if (enrichLive && remainingMs() >= 3500) {
      const missing = items.filter((it) => it.marketable && it.unitPriceCents == null).slice(0, 8);
      for (let i = 0; i < missing.length; i++) {
        if (remainingMs() < 2800) break;
        const target = missing[i];
        try {
          const live = await fetchLivePriceCents(target.hashName, currency, Math.min(4000, remainingMs() - 1200));
          if (live && live.priceCents) {
            target.unitPriceCents = live.priceCents;
            target.totalValueCents = live.priceCents * target.quantity;
            target.priceUpdatedAt = Date.now();
            target.priceSource = 'steam_live';
            safeInsertSnapshot(
              target.hashName,
              currency,
              live.priceCents,
              live.volume,
              'steam_overview',
              1200
            ).catch((snapErr) => console.warn('[inventory] insertSnapshot error:', snapErr && snapErr.message));
          }
        } catch (liveErr) {
          console.warn(`[inventory] live price failed for ${target.hashName}:`, liveErr && liveErr.message);
        }
        if (i < missing.length - 1 && remainingMs() > 3200) {
          await sleep(350);
        }
      }
    }

    // 3. Обмежена фонова синхронізація довідника items (лише при свіжому завантаженні зі Steam)
    if (!fromCache && items.length > 0 && remainingMs() >= 2200) {
      await syncItemsToDbLimited(items, remainingMs);
    }

    // Підрахунок підсумкових метрик і сортування
    let totalValueCents = 0;
    let pricedUnique = 0;
    for (const it of items) {
      if (it.unitPriceCents != null && Number.isFinite(it.unitPriceCents) && it.unitPriceCents > 0) {
        it.totalValueCents = it.unitPriceCents * it.quantity;
        totalValueCents += it.totalValueCents;
        pricedUnique++;
      } else {
        it.totalValueCents = null;
      }
    }

    items.sort((a, b) =>
      (b.totalValueCents || 0) - (a.totalValueCents || 0) ||
      b.quantity - a.quantity ||
      a.hashName.localeCompare(b.hashName)
    );

    return res.status(200).json({
      success: true,
      steamId,
      currency,
      totalAssets: rawData.totalAssets,
      uniqueItems: rawData.uniqueItems,
      pricedUnique,
      totalValueCents,
      partial: Boolean(rawData.partial),
      cached: fromCache,
      stale: isStale,
      warning: warning || undefined,
      sourceCount: rawData.activeCount,
      fetchedAt: rawData.fetchedAt,
      items,
    });
  } catch (fatalErr) {
    console.error('[inventory] fatal error:', fatalErr);
    if (!res.headersSent) {
      return res.status(500).json({
        success: false,
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Внутрішня помилка сервера /api/inventory.',
        detail: fatalErr && fatalErr.message ? String(fatalErr.message).slice(0, 220) : undefined,
      });
    }
  }
};
