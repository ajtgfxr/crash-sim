import { publicRound, syncGame, multiplierAt } from './game.js';

const SCALE = 1000;
const MIN_BET_MILLI = 5000;
const MAX_BET_MILLI = 5000000;
const MAX_MULTIPLIER = 25;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; media-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
};

const json = (body, status = 200, extraHeaders = {}) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...securityHeaders,
    ...extraHeaders
  }
});
const statement = (db, sql, values = []) => db.prepare(sql).bind(...values);
const first = (db, sql, values = []) => statement(db, sql, values).first();
const all = async (db, sql, values = []) => (await statement(db, sql, values).all()).results || [];
function fail(message, status = 400) { const error = new Error(message); error.status = status; throw error; }

function cookieValue(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0 || part.slice(0, index).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(index + 1).trim()); } catch { return ''; }
  }
  return '';
}
function hex(bytes) { return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join(''); }
async function sha256(value) { return hex(await crypto.subtle.digest('SHA-256', typeof value === 'string' ? encoder.encode(value) : value)); }
function randomBytes(size) { const value = new Uint8Array(size); crypto.getRandomValues(value); return value; }
function randomHex(size) { return hex(randomBytes(size)).toUpperCase(); }
function base64(bytes) { let raw = ''; for (const byte of bytes) raw += String.fromCharCode(byte); return btoa(raw); }
function fromBase64(value) { return Uint8Array.from(atob(value), char => char.charCodeAt(0)); }

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' }, key, 256);
  return `pbkdf2-sha256$150000$${base64(salt)}$${base64(new Uint8Array(bits))}`;
}
async function verifyPassword(password, stored) {
  try {
    const [algorithm, iterationsText, saltText, expectedText] = String(stored).split('$');
    const iterations = Number(iterationsText);
    if (algorithm !== 'pbkdf2-sha256' || !Number.isSafeInteger(iterations) || iterations < 100000 || iterations > 500000) return false;
    const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const actual = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: fromBase64(saltText), iterations, hash: 'SHA-256' }, key, 256));
    const expected = fromBase64(expectedText);
    if (actual.length !== expected.length) return false;
    let difference = 0;
    for (let i = 0; i < actual.length; i++) difference |= actual[i] ^ expected[i];
    return difference === 0;
  } catch { return false; }
}
async function parseBody(request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > 16 * 1024) fail('Request body is too large', 413);
  try { return await request.json(); } catch { fail('Invalid JSON request body', 400); }
}
async function rateLimit(request, env, category, max, windowMs) {
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const bucketHash = await sha256(`${category}:${ip}`);
  await statement(env.DB, 'DELETE FROM api_rate_limits WHERE window_started_at < ?', [now - 24 * 60 * 60 * 1000]).run();
  const row = await first(env.DB, `INSERT INTO api_rate_limits(bucket_hash, window_started_at, request_count)
    VALUES(?, ?, 1) ON CONFLICT(bucket_hash, window_started_at)
    DO UPDATE SET request_count = request_count + 1 RETURNING request_count`, [bucketHash, windowStart]);
  if (Number(row?.request_count || 0) > max) fail('Too many requests. Please wait and try again.', 429);
}

async function getUser(request, env) {
  const sid = cookieValue(request, 'crash_sid');
  if (!sid) return null;
  const sidHash = await sha256(sid);
  const row = await first(env.DB, `SELECT u.id, u.username, u.display_id, u.role, u.credits_milli, u.is_active
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.sid_hash = ? AND s.expires_at > ?`, [sidHash, Date.now()]);
  if (!row || !row.is_active) {
    await statement(env.DB, 'DELETE FROM sessions WHERE sid_hash = ?', [sidHash]).run();
    return null;
  }
  return row;
}
const requireAuth = user => { if (!user) fail('Please sign in', 401); };
const requireAdmin = user => { requireAuth(user); if (user.role !== 'admin') fail('Admin access required', 403); };
function publicUser(user) {
  return { id: Number(user.id), username: user.username, role: user.role, credits: Number(user.credits_milli || 0) / SCALE, mustChangePassword: false };
}
function sessionCookie(request, sid, maxAge = SESSION_MS / 1000) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `crash_sid=${encodeURIComponent(sid)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}
async function createSession(env, userId) {
  const sid = randomHex(32).toLowerCase();
  const sidHash = await sha256(sid);
  const expires = Date.now() + SESSION_MS;
  await env.DB.batch([
    statement(env.DB, 'DELETE FROM sessions WHERE expires_at <= ?', [Date.now()]),
    statement(env.DB, 'INSERT INTO sessions(sid_hash, user_id, expires_at) VALUES(?, ?, ?)', [sidHash, userId, expires])
  ]);
  return sid;
}

async function syncCoordinator(env) {
  const stub = env.GAME.getByName('crash-lab-global');
  const response = await stub.fetch('https://game-coordinator.internal/sync');
  if (!response.ok) throw new Error('Game coordinator unavailable');
  return response.json();
}
async function currentGameState(env, userId = null) {
  const sync = await syncCoordinator(env);
  let round = sync.roundId ? await first(env.DB, 'SELECT * FROM rounds WHERE id = ?', [sync.roundId]) : null;
  if (!round) round = await first(env.DB, "SELECT * FROM rounds WHERE status IN ('BETTING', 'FLYING') ORDER BY id DESC LIMIT 1");
  if (!round) round = await first(env.DB, "SELECT * FROM rounds WHERE status = 'CRASHED' ORDER BY id DESC LIMIT 1");
  const gameSettings = Object.fromEntries((await all(env.DB, 'SELECT key, value FROM game_settings')).map(row => [row.key, Number(row.value)]));
  const bets = round ? await all(env.DB, `SELECT b.id, b.user_id, b.stake_milli, b.status, b.cashout_multiplier,
    b.payout_milli, u.display_id FROM bets b JOIN users u ON u.id = b.user_id WHERE b.round_id = ? ORDER BY b.id`, [round.id]) : [];
  return publicRound(round, Date.now(), userId, gameSettings.paused, gameSettings.pause_requested, bets);
}

function creditsToMilli(value) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(number) || number <= 0) return 0;
  const milli = Math.round(number * SCALE);
  return Number.isSafeInteger(milli) && Math.abs(number - milli / SCALE) <= 1e-8 ? milli : 0;
}
function signedMilli(value) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(number) || number === 0 || Math.abs(number) > 100000) return 0;
  const milli = Math.round(number * SCALE);
  return Number.isSafeInteger(milli) && Math.abs(number - milli / SCALE) <= 1e-8 ? milli : 0;
}

async function register(request, env) {
  await rateLimit(request, env, 'auth', 20, 15 * 60 * 1000);
  const body = await parseBody(request);
  const { username, password } = body || {};
  if (typeof username !== 'string' || !/^[A-Za-z0-9_]{3,20}$/.test(username) || typeof password !== 'string' || password.length < 10 || password.length > 128) {
    fail('Username must be 3–20 letters, numbers or _. Password must be 10–128 characters.', 400);
  }
  const displayId = `${100 + Math.floor(Math.random() * 900)}••••${100 + Math.floor(Math.random() * 900)}`;
  try {
    await statement(env.DB, 'INSERT INTO users(username, display_id, password_hash, role, credits_milli) VALUES(?, ?, ?, \'player\', 0)',
      [username, displayId, await hashPassword(password)]).run();
  } catch (error) {
    if (/unique|already exists/i.test(String(error?.message || error))) fail('That username is already in use', 409);
    if (/virtual reserve/i.test(String(error?.message || error))) fail('The virtual reserve cannot fund a new demo account right now', 400);
    throw error;
  }
  const user = await first(env.DB, 'SELECT * FROM users WHERE username = ? COLLATE NOCASE', [username]);
  const sid = await createSession(env, user.id);
  return json({ user: publicUser(user) }, 201, { 'Set-Cookie': sessionCookie(request, sid) });
}

async function login(request, env) {
  await rateLimit(request, env, 'auth', 20, 15 * 60 * 1000);
  const body = await parseBody(request);
  const { username, password } = body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 20 || password.length > 128) fail('Enter your username and password', 400);
  const user = await first(env.DB, 'SELECT * FROM users WHERE username = ? COLLATE NOCASE', [username]);
  if (!user || !user.is_active || !await verifyPassword(password, user.password_hash)) fail('Incorrect login details or account unavailable', 401);
  const sid = await createSession(env, user.id);
  return json({ user: publicUser(user) }, 200, { 'Set-Cookie': sessionCookie(request, sid) });
}

async function history(env, limit = 12) {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 12)));
  return all(env.DB, `SELECT round_code AS code, crash_point AS crashPoint,
    total_bets_milli / 1000.0 AS totalBets, total_payouts_milli / 1000.0 AS totalPayouts,
    datetime(crashed_at / 1000, 'unixepoch') AS time FROM rounds WHERE status = 'CRASHED'
    ORDER BY id DESC LIMIT ?`, [safeLimit]);
}

async function placeBet(request, env, user) {
  requireAuth(user);
  await rateLimit(request, env, 'game-action', 50, 60 * 1000);
  const body = await parseBody(request);
  const stakeMilli = creditsToMilli(body?.stake);
  if (stakeMilli < MIN_BET_MILLI || stakeMilli > MAX_BET_MILLI) fail('Bet must be between 5 and 5,000 demo credits (up to 3 decimal places)');
  let auto = null;
  if (body?.autoCashout !== null && body?.autoCashout !== undefined && body?.autoCashout !== '') {
    const value = Number(body.autoCashout);
    if (!Number.isFinite(value) || value < 1.01 || value > MAX_MULTIPLIER) fail('Auto cash-out value is outside the allowed range');
    auto = Math.round(value * SCALE) / SCALE;
  }
  const state = await currentGameState(env, user.id);
  if (!state || state.state !== 'BETTING') fail('Betting is closed');
  const now = Date.now();
  let inserted;
  try {
    inserted = await statement(env.DB, `INSERT INTO bets(round_id, user_id, stake_milli, auto_cashout)
      SELECT ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM rounds WHERE id = ? AND status = 'BETTING' AND betting_ends_at > ?)
        AND EXISTS (SELECT 1 FROM users WHERE id = ? AND is_active = 1 AND credits_milli >= ?)
        AND NOT EXISTS (SELECT 1 FROM bets WHERE round_id = ? AND user_id = ?)
        AND (SELECT value FROM game_settings WHERE key = 'reserve_milli') + ? >=
          COALESCE((SELECT SUM(stake_milli * 25) FROM bets WHERE status = 'ACTIVE'), 0) + (? * 25)
      RETURNING id`,
      [state.id, user.id, stakeMilli, auto, state.id, now, user.id, stakeMilli, state.id, user.id, stakeMilli, stakeMilli]).first();
  } catch (error) {
    if (/unique/i.test(String(error?.message || error))) fail('You already placed a bet this round');
    if (/virtual reserve/i.test(String(error?.message || error))) fail('The virtual reserve cannot cover all maximum demo payouts right now');
    throw error;
  }
  if (!inserted) {
    const existing = await first(env.DB, 'SELECT status FROM bets WHERE round_id = ? AND user_id = ?', [state.id, user.id]);
    if (existing) fail('You already placed a bet this round');
    const current = await first(env.DB, 'SELECT credits_milli, is_active FROM users WHERE id = ?', [user.id]);
    if (!current?.is_active) fail('Account unavailable', 401);
    if (Number(current.credits_milli) < stakeMilli) fail('Not enough demo credits');
    const round = await first(env.DB, 'SELECT status, betting_ends_at FROM rounds WHERE id = ?', [state.id]);
    if (round?.status !== 'BETTING' || Number(round.betting_ends_at) <= now) fail('Betting is closed');
    fail('The virtual reserve cannot cover all maximum demo payouts right now');
  }
  await syncCoordinator(env);
  const updated = await first(env.DB, 'SELECT * FROM users WHERE id = ?', [user.id]);
  return json({ user: publicUser(updated), state: await currentGameState(env, user.id) });
}

async function cashout(request, env, user) {
  requireAuth(user);
  await rateLimit(request, env, 'game-action', 50, 60 * 1000);
  await currentGameState(env, user.id);
  const round = await first(env.DB, "SELECT * FROM rounds WHERE status = 'FLYING' ORDER BY id DESC LIMIT 1");
  if (!round) fail('The round is not flying');
  const now = Date.now();
  const multiplier = multiplierAt(Number(round.betting_ends_at), now);
  if (multiplier >= Number(round.crash_point)) fail('Too late — the plane has crashed');
  const payout = Math.floor(Number((await first(env.DB, 'SELECT stake_milli FROM bets WHERE round_id = ? AND user_id = ? AND status = \'ACTIVE\'', [round.id, user.id]))?.stake_milli || 0) * Math.round(multiplier * SCALE) / SCALE);
  if (!payout) fail('No active bet to cash out');
  const updatedBet = await statement(env.DB, `UPDATE bets SET status = 'CASHED_OUT', cashout_multiplier = ?, payout_milli = ?
    WHERE round_id = ? AND user_id = ? AND status = 'ACTIVE' RETURNING id`, [multiplier, payout, round.id, user.id]).first();
  if (!updatedBet) fail('No active bet to cash out');
  await syncCoordinator(env);
  const account = await first(env.DB, 'SELECT credits_milli FROM users WHERE id = ?', [user.id]);
  return json({ payout: payout / SCALE, balance: Number(account.credits_milli) / SCALE, multiplier, state: await currentGameState(env, user.id) });
}

async function accountSummary(env, user) {
  requireAuth(user);
  const account = await first(env.DB, 'SELECT id, username, credits_milli, created_at FROM users WHERE id = ?', [user.id]);
  const stats = await first(env.DB, `SELECT COUNT(*) AS rounds,
    SUM(CASE WHEN status = 'CASHED_OUT' THEN 1 ELSE 0 END) AS wins,
    COALESCE(SUM(payout_milli - stake_milli), 0) AS net_milli FROM bets WHERE user_id = ?`, [user.id]);
  const ledger = await all(env.DB, `SELECT amount_milli / 1000.0 AS amount, reason, created_at
    FROM credit_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 20`, [user.id]);
  return json({
    user: { id: Number(account.id), username: account.username, credits: Number(account.credits_milli) / SCALE, created_at: account.created_at },
    stats: { rounds: Number(stats.rounds || 0), wins: Number(stats.wins || 0), net: Number(stats.net_milli) / SCALE }, ledger
  });
}

async function adminOverview(env) {
  const state = await currentGameState(env);
  const users = await first(env.DB, "SELECT COUNT(*) AS total, COALESCE(SUM(is_active), 0) AS active FROM users WHERE role = 'player'");
  const rounds = await first(env.DB, 'SELECT COUNT(*) AS total FROM rounds');
  const credits = await first(env.DB, 'SELECT COALESCE(SUM(credits_milli), 0) AS total FROM users');
  const settingsRows = await all(env.DB, 'SELECT key, value FROM game_settings');
  const s = Object.fromEntries(settingsRows.map(row => [row.key, Number(row.value)]));
  const liabilities = await first(env.DB, 'SELECT COALESCE(SUM(stake_milli * 25), 0) AS total FROM bets WHERE status = \'ACTIVE\'');
  return json({
    users: { total: Number(users.total), active: Number(users.active) }, rounds: { total: Number(rounds.total) },
    credits: { total: Number(credits.total) / SCALE }, reserve: Number(s.reserve_milli) / SCALE,
    reservedLiability: Number(liabilities.total) / SCALE,
    availableReserve: Math.max(0, Number(s.reserve_milli) - Number(liabilities.total)) / SCALE,
    totalIssued: Number(s.total_issued_milli) / SCALE,
    integrityOk: Number(credits.total) + Number(s.reserve_milli) === Number(s.total_issued_milli),
    recent: await history(env, 10),
    game: { pausedByAdmin: !!s.paused || !!s.pause_requested, state: state?.state || 'BETTING' }
  });
}

async function routeApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const user = await getUser(request, env);
  if (path === '/api/health' && method === 'GET') return json({ ok: true, service: 'crash-simulator-cloudflare', mode: 'virtual-credits-only' });
  if (path === '/api/auth/register' && method === 'POST') return register(request, env);
  if (path === '/api/auth/login' && method === 'POST') return login(request, env);
  if (path === '/api/auth/logout' && method === 'POST') {
    const sid = cookieValue(request, 'crash_sid');
    if (sid) await statement(env.DB, 'DELETE FROM sessions WHERE sid_hash = ?', [await sha256(sid)]).run();
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(request, '', 0) });
  }
  if (path === '/api/auth/me' && method === 'GET') return json({ user: user ? publicUser(user) : null });
  if (path === '/api/game/state' && method === 'GET') return json(await currentGameState(env, user?.id ?? null));
  if (path === '/api/game/history' && method === 'GET') return json({ rounds: await history(env, url.searchParams.get('limit')) });
  if (path === '/api/game/bet' && method === 'POST') return placeBet(request, env, user);
  if (path === '/api/game/cashout' && method === 'POST') return cashout(request, env, user);
  if (path === '/api/account/summary' && method === 'GET') return accountSummary(env, user);

  if (path === '/api/admin/overview' && method === 'GET') { requireAdmin(user); return adminOverview(env); }
  if (path === '/api/admin/users' && method === 'GET') {
    requireAdmin(user);
    const q = String(url.searchParams.get('q') || '').slice(0, 30);
    const users = await all(env.DB, `SELECT id, username, role, credits_milli / 1000.0 AS credits, is_active, created_at
      FROM users WHERE role = 'player' AND username LIKE ? ORDER BY id DESC LIMIT 100`, [`%${q}%`]);
    return json({ users });
  }
  const creditMatch = path.match(/^\/api\/admin\/users\/(\d+)\/credits$/);
  if (creditMatch && method === 'POST') {
    requireAdmin(user);
    const body = await parseBody(request);
    const id = Number(creditMatch[1]);
    const amountMilli = signedMilli(body?.amount);
    const reason = String(body?.reason || '').trim().slice(0, 120);
    if (!Number.isSafeInteger(id) || !amountMilli || reason.length < 4) fail('Provide a valid adjustment (up to 100,000 credits) and a reason');
    const target = await first(env.DB, 'SELECT id, role FROM users WHERE id = ?', [id]);
    if (!target || target.role !== 'player') fail('Player not found', 404);
    try {
      const inserted = await statement(env.DB, 'INSERT INTO admin_adjustments(admin_id, target_user_id, amount_milli, reason) VALUES(?, ?, ?, ?) RETURNING id', [user.id, id, amountMilli, reason]).first();
      if (!inserted) fail('Adjustment was not applied');
    } catch (error) {
      const message = String(error?.message || error);
      if (/Player not found/i.test(message)) fail('Player not found', 404);
      if (/negative/i.test(message)) fail('Adjustment would make balance negative');
      if (/reserve/i.test(message)) fail('The uncommitted virtual reserve does not have enough demo credits');
      throw error;
    }
    const updated = await first(env.DB, 'SELECT id, username, credits_milli FROM users WHERE id = ?', [id]);
    return json({ user: { id: Number(updated.id), username: updated.username, credits: Number(updated.credits_milli) / SCALE } });
  }
  const statusMatch = path.match(/^\/api\/admin\/users\/(\d+)\/status$/);
  if (statusMatch && method === 'POST') {
    requireAdmin(user);
    const body = await parseBody(request);
    const id = Number(statusMatch[1]);
    if (!Number.isSafeInteger(id) || typeof body?.active !== 'boolean') fail('Invalid request');
    const target = await first(env.DB, 'SELECT id, role FROM users WHERE id = ?', [id]);
    if (!target || target.role !== 'player') fail('Player not found', 404);
    const active = body.active ? 1 : 0;
    await env.DB.batch([
      statement(env.DB, 'UPDATE users SET is_active = ? WHERE id = ? AND role = \'player\'', [active, id]),
      statement(env.DB, 'DELETE FROM sessions WHERE user_id = ? AND ? = 0', [id, active]),
      statement(env.DB, `INSERT INTO admin_audit(admin_id, target_user_id, action, details) VALUES(?, ?, ?, '')`, [user.id, id, active ? 'PLAYER_ACTIVATED' : 'PLAYER_SUSPENDED'])
    ]);
    return json({ ok: true });
  }
  if (path === '/api/admin/audit' && method === 'GET') {
    requireAdmin(user);
    return json({ entries: await all(env.DB, `SELECT a.action, a.details, a.created_at, ad.username AS admin, u.username AS target
      FROM admin_audit a JOIN users ad ON ad.id = a.admin_id LEFT JOIN users u ON u.id = a.target_user_id
      ORDER BY a.id DESC LIMIT 100`) });
  }
  if (path === '/api/admin/game/pause' && method === 'POST') {
    requireAdmin(user);
    const body = await parseBody(request);
    if (typeof body?.paused !== 'boolean') fail('Invalid pause request');
    await env.DB.batch(body.paused ? [
      statement(env.DB, "UPDATE game_settings SET value = 1 WHERE key = 'pause_requested'"),
      statement(env.DB, "UPDATE game_settings SET value = 0 WHERE key = 'paused'")
    ] : [
      statement(env.DB, "UPDATE game_settings SET value = 0 WHERE key = 'pause_requested'"),
      statement(env.DB, "UPDATE game_settings SET value = 0 WHERE key = 'paused'")
    ]);
    const state = await currentGameState(env);
    const s = Object.fromEntries((await all(env.DB, 'SELECT key, value FROM game_settings')).map(row => [row.key, Number(row.value)]));
    return json({ pausedByAdmin: !!s.paused || !!s.pause_requested, state: state?.state || 'STOPPED' });
  }
  return json({ error: 'API endpoint not found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await routeApi(request, env); }
      catch (error) {
        const status = Number(error?.status) || 500;
        if (status >= 500) console.error('Worker API error:', error);
        return json({ error: status >= 500 ? 'Unexpected server error' : error.message }, status);
      }
    }
    const response = await env.ASSETS.fetch(request);
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
};

export class GameCoordinator {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  async syncAndSchedule() {
    const result = await syncGame(this.env, Date.now());
    const next = result.nextAlarmAt == null ? null : Math.max(Date.now() + 50, Math.ceil(result.nextAlarmAt));
    const current = await this.ctx.storage.getAlarm();
    if (next == null) {
      if (current != null) await this.ctx.storage.deleteAlarm();
    } else if (current == null || Math.abs(current - next) > 20) {
      await this.ctx.storage.setAlarm(next);
    }
    return { roundId: result.round ? Number(result.round.id) : null, nextAlarmAt: next };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/sync') return new Response('Not found', { status: 404 });
    return Response.json(await this.syncAndSchedule());
  }

  async alarm() {
    try {
      await this.syncAndSchedule();
    } catch (error) {
      console.error('Game alarm failed; retrying:', error);
      await this.ctx.storage.setAlarm(Date.now() + 5000);
    }
  }
}
