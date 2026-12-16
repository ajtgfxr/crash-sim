const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const path = require('node:path');
const db = require('./db');
const game = require('./game');
const config = require('./config');

const app = express();
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: {
  directives: {
    defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"], fontSrc: ["'self'"], mediaSrc: ["'self'"], objectSrc: ["'none'"],
    upgradeInsecureRequests: null
  }
}}));
app.use(express.json({ limit: '16kb' }));
app.use(express.urlencoded({ extended: false, limit: '8kb' }));

const CREDITS_SCALE = config.creditsScale;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });
const actionLimiter = rateLimit({ windowMs: 60 * 1000, limit: 50, standardHeaders: 'draft-7', legacyHeaders: false });

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(x => x.trim()).filter(Boolean).map(x => {
    const i = x.indexOf('=');
    try { return [x.slice(0, i), decodeURIComponent(x.slice(i + 1))]; }
    catch { return [x.slice(0, i), '']; }
  }));
}
function sessionMiddleware(req, res, next) {
  const sid = parseCookies(req.headers.cookie).crash_sid;
  req.user = null;
  req.sessionId = null;
  if (sid) {
    const row = db.prepare(`SELECT s.sid,u.id,u.username,u.display_id,u.role,u.credits_milli,u.is_active
      FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.sid=? AND s.expires_at>?`).get(sid, Date.now());
    if (row && row.is_active) { req.user = row; req.sessionId = sid; }
    else if (row) db.prepare('DELETE FROM sessions WHERE sid=?').run(sid);
  }
  req.login = user => {
    const nonce = crypto.randomBytes(32);
    const id = crypto.createHmac('sha256', config.sessionSecret).update(nonce).digest('hex');
    db.prepare('INSERT INTO sessions(sid,user_id,expires_at) VALUES(?,?,?)').run(id, user.id, Date.now() + SESSION_MS);
    res.cookie('crash_sid', id, {
      httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production',
      path: '/', maxAge: SESSION_MS
    });
  };
  next();
}
app.use(sessionMiddleware);

const requireAuth = (req, res, next) => req.user ? next() : res.status(401).json({ error: 'Please sign in' });
const requireAdmin = (req, res, next) => req.user?.role === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' });
const usernameOk = s => typeof s === 'string' && /^[A-Za-z0-9_]{3,20}$/.test(s);
const publicUser = u => ({
  id: u.id, username: u.username, role: u.role,
  credits: Number(u.credits_milli || 0) / CREDITS_SCALE,
  mustChangePassword: !!u.must_change_pw
});
function displayId() {
  for (let attempt = 0; attempt < 30; attempt++) {
    const id = `${crypto.randomInt(100, 1000)}••••${crypto.randomInt(100, 1000)}`;
    if (!db.prepare('SELECT 1 FROM users WHERE display_id=?').get(id)) return id;
  }
  return crypto.randomBytes(6).toString('hex');
}
function signedMilli(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(n) || n === 0 || Math.abs(n) > 100000) return 0;
  const milli = Math.round(n * CREDITS_SCALE);
  if (!Number.isSafeInteger(milli) || Math.abs(n - milli / CREDITS_SCALE) > 1e-8) return 0;
  return milli;
}

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'crash-simulator', mode: 'virtual-credits-only' }));
app.post('/api/auth/register', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (!usernameOk(username) || typeof password !== 'string' || password.length < 10 || password.length > 72) {
    return res.status(400).json({ error: 'Username must be 3–20 letters, numbers or _. Password must be 10–72 characters.' });
  }
  try {
    const hash = await bcrypt.hash(password, 12);
    const create = db.transaction(() => {
      const reserve = db.prepare("SELECT value FROM game_settings WHERE key='reserve_milli'").get().value;
      if (reserve - config.startingCreditsMilli < game.reservedPayoutMilli()) throw new Error('The virtual reserve cannot fund a new demo account right now');
      const result = db.prepare('INSERT INTO users(username,display_id,password_hash,credits_milli) VALUES(?,?,?,?)')
        .run(username, displayId(), hash, config.startingCreditsMilli);
      db.prepare("UPDATE game_settings SET value=value-? WHERE key='reserve_milli'").run(config.startingCreditsMilli);
      db.prepare('INSERT INTO credit_ledger(user_id,amount_milli,reason) VALUES(?,?,?)')
        .run(result.lastInsertRowid, config.startingCreditsMilli, 'WELCOME_DEMO_CREDITS');
      return db.prepare('SELECT id,username,role,credits_milli FROM users WHERE id=?').get(result.lastInsertRowid);
    });
    const user = create();
    req.login(user);
    res.status(201).json({ user: publicUser(user) });
  } catch (e) {
    if (e.message.startsWith('The virtual reserve')) return res.status(400).json({ error: e.message });
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'That username is already in use' });
    console.error('Registration failed:', e);
    res.status(500).json({ error: 'Could not create this account' });
  }
});
app.post('/api/auth/login', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 20 || password.length > 72) {
    return res.status(400).json({ error: 'Enter your username and password' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(username);
  const valid = user && await bcrypt.compare(password, user.password_hash);
  if (!valid || !user.is_active) return res.status(401).json({ error: 'Incorrect login details or account unavailable' });
  req.login(user);
  res.json({ user: publicUser(user) });
});
app.post('/api/auth/logout', (req, res) => {
  if (req.sessionId) db.prepare('DELETE FROM sessions WHERE sid=?').run(req.sessionId);
  res.clearCookie('crash_sid', { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: '/' });
  res.json({ ok: true });
});
app.get('/api/auth/me', (req, res) => res.json({ user: req.user ? publicUser(req.user) : null }));

app.get('/api/game/state', (req, res) => res.json(game.getState(req.user?.id ?? null)));
app.get('/api/game/history', (_req, res) => res.json({ rounds: game.history(12) }));
app.post('/api/game/bet', requireAuth, actionLimiter, (req, res) => {
  try {
    const result = game.bet(req.user.id, req.body?.stake, req.body?.autoCashout ?? null);
    res.json({ user: publicUser(result.user), state: result.state });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/game/cashout', requireAuth, actionLimiter, (req, res) => {
  try { res.json(game.cashout(req.user.id)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/account/summary', requireAuth, (req, res) => {
  const row = db.prepare('SELECT id,username,credits_milli,created_at FROM users WHERE id=?').get(req.user.id);
  const bets = db.prepare(`SELECT COUNT(*) AS rounds,
    SUM(CASE WHEN status='CASHED_OUT' THEN 1 ELSE 0 END) AS wins,
    COALESCE(SUM(payout_milli-stake_milli),0) AS net_milli FROM bets WHERE user_id=?`).get(req.user.id);
  const ledger = db.prepare('SELECT amount_milli,reason,created_at FROM credit_ledger WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id)
    .map(x => ({ amount: x.amount_milli / CREDITS_SCALE, reason: x.reason, created_at: x.created_at }));
  res.json({
    user: { id: row.id, username: row.username, credits: row.credits_milli / CREDITS_SCALE, created_at: row.created_at },
    stats: { rounds: bets.rounds || 0, wins: bets.wins || 0, net: bets.net_milli / CREDITS_SCALE },
    ledger
  });
});

app.get('/api/admin/overview', requireAuth, requireAdmin, (_req, res) => res.json(game.overview()));
app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  const q = String(req.query.q || '').slice(0, 30);
  const users = db.prepare(`SELECT id,username,role,credits_milli / ? AS credits,is_active,created_at
    FROM users WHERE role='player' AND username LIKE ? ORDER BY id DESC LIMIT 100`).all(CREDITS_SCALE, `%${q}%`);
  res.json({ users });
});
app.post('/api/admin/users/:id/credits', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const amountMilli = signedMilli(req.body?.amount);
  const reason = String(req.body?.reason || '').trim().slice(0, 120);
  if (!Number.isSafeInteger(id) || !amountMilli || reason.length < 4) {
    return res.status(400).json({ error: 'Provide a valid adjustment (up to 100,000 credits) and a reason' });
  }
  const tx = db.transaction(() => {
    const target = db.prepare('SELECT id,role,credits_milli FROM users WHERE id=?').get(id);
    if (!target || target.role === 'admin') throw new Error('Player not found');
    const newBalance = target.credits_milli + amountMilli;
    if (newBalance < 0) throw new Error('Adjustment would make balance negative');
    const reserve = db.prepare("SELECT value FROM game_settings WHERE key='reserve_milli'").get().value;
    if (amountMilli > 0 && reserve - amountMilli < game.reservedPayoutMilli()) throw new Error('The uncommitted virtual reserve does not have enough demo credits');
    db.prepare('UPDATE users SET credits_milli=? WHERE id=?').run(newBalance, id);
    db.prepare("UPDATE game_settings SET value=value-? WHERE key='reserve_milli'").run(amountMilli);
    db.prepare('INSERT INTO credit_ledger(user_id,amount_milli,reason) VALUES(?,?,?)').run(id, amountMilli, `ADMIN: ${reason}`);
    db.prepare('INSERT INTO admin_audit(admin_id,target_user_id,action,details) VALUES(?,?,?,?)')
      .run(req.user.id, id, 'CREDIT_ADJUSTMENT', `${amountMilli / CREDITS_SCALE}: ${reason}`);
    const updated = db.prepare('SELECT id,username,credits_milli FROM users WHERE id=?').get(id);
    return { id: updated.id, username: updated.username, credits: updated.credits_milli / CREDITS_SCALE };
  });
  try { res.json({ user: tx() }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/admin/users/:id/status', requireAuth, requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const active = req.body?.active;
  if (!Number.isSafeInteger(id) || typeof active !== 'boolean') return res.status(400).json({ error: 'Invalid request' });
  if (id === req.user.id) return res.status(400).json({ error: 'You cannot suspend your own admin account' });
  const target = db.prepare('SELECT id,role FROM users WHERE id=?').get(id);
  if (!target || target.role === 'admin') return res.status(404).json({ error: 'Player not found' });
  const tx = db.transaction(() => {
    db.prepare('UPDATE users SET is_active=? WHERE id=?').run(active ? 1 : 0, id);
    if (!active) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    db.prepare('INSERT INTO admin_audit(admin_id,target_user_id,action,details) VALUES(?,?,?,?)')
      .run(req.user.id, id, active ? 'PLAYER_ACTIVATED' : 'PLAYER_SUSPENDED', '');
  });
  tx();
  res.json({ ok: true });
});
app.get('/api/admin/audit', requireAuth, requireAdmin, (_req, res) => {
  res.json({ entries: db.prepare(`SELECT a.action,a.details,a.created_at,ad.username AS admin,u.username AS target
    FROM admin_audit a JOIN users ad ON ad.id=a.admin_id LEFT JOIN users u ON u.id=a.target_user_id
    ORDER BY a.id DESC LIMIT 100`).all() });
});
app.post('/api/admin/game/pause', requireAuth, requireAdmin, (req, res) => {
  if (typeof req.body?.paused !== 'boolean') return res.status(400).json({ error: 'Invalid pause request' });
  res.json(game.setAdminPause(req.body.paused));
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));
app.get('*', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: 'Unexpected server error' }); });

game.start();
const server = app.listen(config.port, () => console.log(`Crash Simulator running on http://localhost:${config.port}`));
function shutdown() { game.stop(); server.close(() => { db.close(); process.exit(0); }); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
