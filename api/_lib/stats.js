'use strict';

function computePeriodChange(points, msWindow, latestPriceCents) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const lastTs = points[points.length - 1].t;
  const cutoff = lastTs - msWindow;
  // Require at least one point near or before the window boundary (within 35% tolerance)
  const earliest = points[0].t;
  if (lastTs - earliest < msWindow * 0.45) {
    return null;
  }
  let basePt = points[0];
  for (const pt of points) {
    if (pt.t <= cutoff) basePt = pt;
    else break;
  }
  const current = Number.isFinite(latestPriceCents) ? latestPriceCents : points[points.length - 1].p;
  if (!basePt || !basePt.p || basePt.p <= 0) return null;
  const diffCents = Math.round(current - basePt.p);
  const pct = ((current - basePt.p) / basePt.p) * 100;
  return { diffCents, pct: Number(pct.toFixed(2)), basePriceCents: basePt.p };
}

function analyzeSeries(points) {
  const clean = (Array.isArray(points) ? points : [])
    .filter((pt) => pt && Number.isFinite(pt.t) && Number.isFinite(pt.p) && pt.p > 0)
    .sort((a, b) => a.t - b.t);

  if (!clean.length) {
    return { pointCount: 0, sufficient: false };
  }

  const prices = clean.map((pt) => pt.p);
  const current = prices[prices.length - 1];
  const start = prices[0];
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
  const spanHours = (clean[clean.length - 1].t - clean[0].t) / (1000 * 3600);
  const spanDays = spanHours / 24;

  // Step returns volatility
  const returns = [];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i - 1] > 0) {
      returns.push((prices[i] - prices[i - 1]) / prices[i - 1]);
    }
  }
  const meanRet = returns.length ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
  const variance = returns.length > 1
    ? returns.reduce((acc, r) => acc + Math.pow(r - meanRet, 2), 0) / (returns.length - 1)
    : 0;
  const stepVolatilityPct = Math.sqrt(variance) * 100;

  // Linear regression slope (cents per day)
  let slopePctPerDay = 0;
  if (clean.length >= 2 && spanDays > 0.02) {
    const t0 = clean[0].t;
    const xs = clean.map((pt) => (pt.t - t0) / (1000 * 3600 * 24));
    const xMean = xs.reduce((a, b) => a + b, 0) / xs.length;
    const yMean = avg;
    let num = 0;
    let den = 0;
    for (let i = 0; i < xs.length; i++) {
      num += (xs[i] - xMean) * (prices[i] - yMean);
      den += (xs[i] - xMean) * (xs[i] - xMean);
    }
    if (den > 0 && yMean > 0) {
      slopePctPerDay = ((num / den) / yMean) * 100;
    }
  }

  // Simple Moving Averages on recent observations
  const smaTail = (n) => {
    const slice = prices.slice(-Math.min(n, prices.length));
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  };
  const smaShort = smaTail(Math.max(2, Math.floor(prices.length * 0.2)));
  const smaLong = smaTail(Math.max(3, Math.floor(prices.length * 0.6)));

  // Volume summary if present
  const volPts = clean.filter((pt) => pt.v != null && Number.isFinite(pt.v) && pt.v >= 0);
  const avgVolume = volPts.length
    ? Math.round(volPts.reduce((a, b) => a + b.v, 0) / volPts.length)
    : null;
  const recentVolSlice = volPts.slice(-Math.min(5, volPts.length));
  const recentVolume = recentVolSlice.length
    ? Math.round(recentVolSlice.reduce((a, b) => a + b.v, 0) / recentVolSlice.length)
    : null;

  const totalChangePct = start > 0 ? ((current - start) / start) * 100 : 0;
  const ch24h = computePeriodChange(clean, 24 * 3600 * 1000, current);
  const ch7d = computePeriodChange(clean, 7 * 24 * 3600 * 1000, current);
  const ch30d = computePeriodChange(clean, 30 * 24 * 3600 * 1000, current);

  let volatilityLevel = 'low';
  if (stepVolatilityPct >= 5) volatilityLevel = 'high';
  else if (stepVolatilityPct >= 1.8) volatilityLevel = 'medium';

  let direction = 'sideways';
  if (slopePctPerDay > 0.25 || totalChangePct > 3.5) direction = 'up';
  else if (slopePctPerDay < -0.25 || totalChangePct < -3.5) direction = 'down';

  return {
    pointCount: clean.length,
    sufficient: clean.length >= 3,
    spanHours: Number(spanHours.toFixed(1)),
    spanDays: Number(spanDays.toFixed(2)),
    currentPriceCents: current,
    startPriceCents: start,
    minPriceCents: min,
    maxPriceCents: max,
    avgPriceCents: Math.round(avg),
    smaShortCents: Math.round(smaShort),
    smaLongCents: Math.round(smaLong),
    totalChangePct: Number(totalChangePct.toFixed(2)),
    slopePctPerDay: Number(slopePctPerDay.toFixed(3)),
    stepVolatilityPct: Number(stepVolatilityPct.toFixed(2)),
    volatilityLevel,
    direction,
    avgVolume,
    recentVolume,
    change24h: ch24h,
    change7d: ch7d,
    change30d: ch30d,
    sampledSeries: downsample(clean, 40).map((pt) => ({
      date: new Date(pt.t).toISOString().slice(0, 16).replace('T', ' '),
      price: Number((pt.p / 100).toFixed(2)),
      volume: pt.v != null ? pt.v : undefined,
    })),
  };
}

function downsample(arr, maxLen) {
  if (arr.length <= maxLen) return arr;
  const out = [];
  const step = (arr.length - 1) / (maxLen - 1);
  for (let i = 0; i < maxLen; i++) {
    out.push(arr[Math.round(i * step)]);
  }
  return out;
}

module.exports = {
  computePeriodChange,
  analyzeSeries,
  downsample,
};
