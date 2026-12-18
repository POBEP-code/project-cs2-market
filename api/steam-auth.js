'use strict';

const { handlePreflight, getBaseUrl } = require('./_lib/security');
const { isSessionConfigured, verifySession, setSessionCookie, clearSessionCookie } = require('./_lib/session');

const STEAM_OPENID_URL = 'https://steamcommunity.com/openid/login';

async function fetchSteamProfile(steamId) {
  const apiKey = (process.env.STEAM_WEB_API_KEY || '').trim();
  if (apiKey) {
    try {
      const url = `https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/?key=${encodeURIComponent(apiKey)}&steamids=${encodeURIComponent(steamId)}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(7000) });
      if (r.ok) {
        const d = await r.json();
        const p = d && d.response && d.response.players && d.response.players[0];
        if (p) {
          return {
            personaName: p.personaname || `Steam ${steamId}`,
            avatar: p.avatarfull || p.avatarmedium || p.avatar || '',
          };
        }
      }
    } catch {
      // Fallback to public XML
    }
  }

  try {
    const r = await fetch(`https://steamcommunity.com/profiles/${steamId}/?xml=1`, {
      signal: AbortSignal.timeout(7000),
      headers: { 'User-Agent': 'CS2-Market-Tracker/2.0' },
    });
    if (r.ok) {
      const xml = await r.text();
      const nameMatch = xml.match(/<steamID><!\[CDATA\[(.*?)\]\]><\/steamID>/);
      const avatarMatch = xml.match(/<avatarFull><!\[CDATA\[(https:\/\/[^\]]+)\]\]><\/avatarFull>/);
      return {
        personaName: nameMatch ? nameMatch[1].trim() : `Steam ${steamId}`,
        avatar: avatarMatch ? avatarMatch[1].trim() : '',
      };
    }
  } catch {
    // Graceful default
  }

  return { personaName: `Steam ${steamId}`, avatar: '' };
}

module.exports = async function handler(req, res) {
  if (handlePreflight(req, res)) return;

  const action = String((req.query && req.query.action) || 'me');
  const baseUrl = getBaseUrl(req);
  const callbackUrl = `${baseUrl}/api/steam-auth?action=callback`;

  if (action === 'me') {
    const session = verifySession(req);
    return res.status(200).json({
      authenticated: Boolean(session),
      sessionConfigured: isSessionConfigured(),
      user: session
        ? { steamId: session.steamId, personaName: session.personaName, avatar: session.avatar }
        : null,
    });
  }

  if (action === 'logout') {
    clearSessionCookie(req, res);
    return res.status(200).json({ ok: true, authenticated: false });
  }

  if (action === 'login') {
    if (!isSessionConfigured()) {
      return res.status(503).json({
        error: 'SESSION_SECRET_NOT_CONFIGURED',
        message: 'Додайте змінну середовища SESSION_SECRET (мінімум 32 символи) у налаштуваннях Vercel для безпечної авторизації Steam OpenID.',
      });
    }
    const params = new URLSearchParams({
      'openid.ns': 'http://specs.openid.net/auth/2.0',
      'openid.mode': 'checkid_setup',
      'openid.return_to': callbackUrl,
      'openid.realm': baseUrl,
      'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
      'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
    });
    res.setHeader('Location', `${STEAM_OPENID_URL}?${params.toString()}`);
    return res.status(302).end();
  }

  if (action === 'callback') {
    const q = req.query || {};
    if (q['openid.mode'] === 'cancel') {
      res.setHeader('Location', `${baseUrl}/?tab=portfolio&steam=cancelled`);
      return res.status(302).end();
    }

    if (q['openid.mode'] !== 'id_res') {
      res.setHeader('Location', `${baseUrl}/?tab=portfolio&steam=error&reason=invalid_mode`);
      return res.status(302).end();
    }

    const opEndpoint = String(q['openid.op_endpoint'] || '');
    const returnTo = String(q['openid.return_to'] || '');
    const claimedId = String(q['openid.claimed_id'] || '');

    if (opEndpoint !== STEAM_OPENID_URL) {
      res.setHeader('Location', `${baseUrl}/?tab=portfolio&steam=error&reason=invalid_endpoint`);
      return res.status(302).end();
    }

    if (!returnTo.startsWith(`${baseUrl}/api/steam-auth`)) {
      res.setHeader('Location', `${baseUrl}/?tab=portfolio&steam=error&reason=return_to_mismatch`);
      return res.status(302).end();
    }

    const idMatch = claimedId.match(/^https?:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/);
    if (!idMatch) {
      res.setHeader('Location', `${baseUrl}/?tab=portfolio&steam=error&reason=invalid_steamid`);
      return res.status(302).end();
    }

    // Verify assertion directly with Steam OpenID 2.0 server
    const verifyParams = new URLSearchParams();
    for (const [key, val] of Object.entries(q)) {
      if (key.startsWith('openid.')) {
        verifyParams.append(key, Array.isArray(val) ? val[0] : String(val));
      }
    }
    verifyParams.set('openid.mode', 'check_authentication');

    try {
      const verifyRes = await fetch(STEAM_OPENID_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: verifyParams.toString(),
        signal: AbortSignal.timeout(10000),
      });
      const verifyText = await verifyRes.text();
      if (!/is_valid\s*:\s*true/i.test(verifyText)) {
        res.setHeader('Location', `${baseUrl}/?tab=portfolio&steam=error&reason=signature_invalid`);
        return res.status(302).end();
      }

      const steamId = idMatch[1];
      const profile = await fetchSteamProfile(steamId);
      setSessionCookie(req, res, {
        steamId,
        personaName: profile.personaName,
        avatar: profile.avatar,
      });

      res.setHeader('Location', `${baseUrl}/?tab=portfolio&steam=connected`);
      return res.status(302).end();
    } catch {
      res.setHeader('Location', `${baseUrl}/?tab=portfolio&steam=error&reason=verify_failed`);
      return res.status(302).end();
    }
  }

  return res.status(400).json({ error: 'Unknown action' });
};
