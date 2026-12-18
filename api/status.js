'use strict';

const { handlePreflight } = require('./_lib/security');
const { isDbConfigured, query } = require('./_lib/db');
const { isSessionConfigured, verifySession } = require('./_lib/session');

module.exports = async function handler(req, res) {
  if (handlePreflight(req, res)) return;

  let dbConnected = false;
  if (isDbConfigured()) {
    try {
      const r = await query('SELECT 1 AS ok');
      dbConnected = Boolean(r && r.rows && r.rows.length);
    } catch {
      dbConnected = false;
    }
  }

  const session = verifySession(req);

  return res.status(200).json({
    ok: true,
    service: 'cs2-market-tracker',
    version: '2.0.0',
    geminiConfigured: Boolean((process.env.GEMINI_API_KEY || '').trim()),
    geminiModel: (process.env.GEMINI_MODEL || 'gemini-3.8-flash').trim(),
    dbConfigured: isDbConfigured(),
    dbConnected,
    steamApiKeyConfigured: Boolean((process.env.STEAM_WEB_API_KEY || '').trim()),
    sessionConfigured: isSessionConfigured(),
    appUrlConfigured: Boolean((process.env.APP_URL || '').trim()),
    authenticated: Boolean(session),
    user: session ? { steamId: session.steamId, personaName: session.personaName, avatar: session.avatar } : null,
  });
};
