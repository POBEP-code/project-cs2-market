'use strict';

const { handlePreflight, readJsonBody } = require('./_lib/security');
const { verifySession } = require('./_lib/session');
const { isDbConfigured, getUserWatchlist, syncUserWatchlist } = require('./_lib/db');

module.exports = async function handler(req, res) {
  if (handlePreflight(req, res)) return;

  const session = verifySession(req);
  if (!session || !isDbConfigured()) {
    return res.status(200).json({
      success: true,
      synced: false,
      reason: !session ? 'not_authenticated' : 'db_not_configured',
      items: [],
    });
  }

  if (req.method === 'GET') {
    const items = await getUserWatchlist(session.steamId);
    return res.status(200).json({ success: true, synced: true, items });
  }

  if (req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const ok = await syncUserWatchlist(session.steamId, body.items || []);
      return res.status(200).json({ success: true, synced: ok });
    } catch {
      return res.status(400).json({ success: false, error: 'Invalid JSON body' });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
