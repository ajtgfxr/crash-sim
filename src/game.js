const crypto = require('node:crypto');
const db = require('./db');
const config = require('./config');
const { multiplierAt: multiplierFormula, crashFromSample, creditsToMilli, payoutMilli } = require('./math');

const statements = {
  activeRound: db.prepare("SELECT * FROM rounds WHERE status IN ('BETTING','FLYING') ORDER BY id DESC LIMIT 1"),
  roundById: db.prepare('SELECT * FROM rounds WHERE id = ?'),
  createRound: db.prepare(`INSERT INTO rounds(round_code,status,started_at,betting_ends_at)
    VALUES(?, 'BETTING', ?, ?)`),
  setFlying: db.prepare("UPDATE rounds SET status='FLYING' WHERE id=? AND status='BETTING'"),
  setCrashed: db.prepare("UPDATE rounds SET status='CRASHED', crash_point=?, crashed_at=? WHERE id=? AND status='FLYING'"),
  activeBets: db.prepare("SELECT b.*,u.display_id FROM bets b JOIN users u ON u.id=b.user_id WHERE b.round_id=? AND b.status='ACTIVE'"),
  roundBets: db.prepare(`SELECT b.id,b.user_id,b.stake_milli,b.status,b.cashout_multiplier,b.payout_milli,u.display_id
    FROM bets b JOIN users u ON u.id=b.user_id WHERE b.round_id=? ORDER BY b.id`),
  getBet: db.prepare('SELECT * FROM bets WHERE round_id=? AND user_id=?'),
  user: db.prepare('SELECT id,username,display_id,credits_milli,role,is_active FROM users WHERE id=?'),
  debit: db.prepare('UPDATE users SET credits_milli=credits_milli-? WHERE id=? AND credits_milli>=?'),
  credit: db.prepare('UPDATE users SET credits_milli=credits_milli+? WHERE id=?'),
  insertBet: db.prepare('INSERT INTO bets(round_id,user_id,stake_milli,auto_cashout) VALUES(?,?,?,?)'),
  ledger: db.prepare('INSERT INTO credit_ledger(user_id,amount_milli,reason,reference_id) VALUES(?,?,?,?)'),
  totals: db.prepare('UPDATE rounds SET total_bets_milli=total_bets_milli+? WHERE id=?'),
  cashBet: db.prepare("UPDATE bets SET status='CASHED_OUT',cashout_multiplier=?,payout_milli=? WHERE id=? AND status='ACTIVE'"),
  payoutTotal: db.prepare('UPDATE rounds SET total_payouts_milli=total_payouts_milli+? WHERE id=?'),
  getReserve: db.prepare("SELECT value FROM game_settings WHERE key='reserve_milli'"),
  setReserve: db.prepare("UPDATE game_settings SET value=? WHERE key='reserve_milli'"),
  allActiveBets: db.prepare("SELECT stake_milli FROM bets WHERE status='ACTIVE'")
};

function reservedPayoutMilli() {
  return statements.allActiveBets.all().reduce((total, bet) => total + payoutMilli(bet.stake_milli, config.maxMultiplier), 0);
}

const placeBetTx = db.transaction((round, userId, stakeMilli, autoCashout) => {
  const user = statements.user.get(userId);
  if (!user || !user.is_active) throw new Error('Account unavailable');
  if (statements.getBet.get(round.id, userId)) throw new Error('You already placed a bet this round');
  const reserve = statements.getReserve.get().value;
  const requiredForBet = reservedPayoutMilli() + payoutMilli(stakeMilli, config.maxMultiplier);
  if (reserve + stakeMilli < requiredForBet) throw new Error('The virtual reserve cannot cover all maximum demo payouts right now');
  const changed = statements.debit.run(stakeMilli, userId, stakeMilli);
  if (!changed.changes) throw new Error('Not enough demo credits');
  const result = statements.insertBet.run(round.id, userId, stakeMilli, autoCashout);
  statements.setReserve.run(reserve + stakeMilli);
  statements.ledger.run(userId, -stakeMilli, 'ROUND_BET', result.lastInsertRowid);
  statements.totals.run(stakeMilli, round.id);
  const updated = statements.user.get(userId);
  return { ...updated, credits: updated.credits_milli / config.creditsScale };
});

const cashoutTx = db.transaction((bet, userId, multiplier) => {
  const calculated = payoutMilli(bet.stake_milli, multiplier);
  const reserve = statements.getReserve.get().value;
  if (reserve < calculated) throw new Error('Virtual reserve integrity check failed; payout was not changed');
  const payout = calculated;
  const changed = statements.cashBet.run(multiplier, payout, bet.id);
  if (!changed.changes) throw new Error('Bet is no longer active');
  statements.credit.run(payout, userId);
  statements.setReserve.run(reserve - payout);
  statements.ledger.run(userId, payout, 'ROUND_PAYOUT', bet.id);
  statements.payoutTotal.run(payout, bet.round_id);
  return { payout, balanceMilli: statements.user.get(userId).credits_milli };
});

let currentRound = null;
let timer = null;
let gamePaused = false;
let pauseRequested = false;

function crashPoint() {
  // Match CrashMath.gd: sample a uniform u in (0,1], then floor to 0.001x.
  const bytes = crypto.randomBytes(4).readUInt32BE(0);
  const u = (bytes + 1) / 4294967297;
  return crashFromSample(u, config.returnRate, config.maxMultiplier);
}
function multiplierAt(round, now = Date.now()) {
  return Math.min(config.maxMultiplier, multiplierFormula(round.betting_ends_at, now, config.maxMultiplier));
}
function publicRound(round, now = Date.now(), userId = null) {
  const state = gamePaused && round.status === 'CRASHED' ? 'STOPPED' : round.status;
  const bets = statements.roundBets.all(round.id).map(b => ({
    displayId: b.display_id,
    isMe: userId != null && b.user_id === userId,
    stake: b.stake_milli / config.creditsScale,
    status: b.status,
    cashoutMultiplier: b.cashout_multiplier,
    payout: b.payout_milli / config.creditsScale
  }));
  return {
    id: round.id,
    code: round.round_code,
    state,
    serverTime: now,
    bettingEndsAt: round.betting_ends_at,
    startedAt: round.started_at,
    multiplier: state === 'FLYING' ? multiplierAt(round, now) : 1,
    // Deliberately never disclose the hidden endpoint before the round has ended.
    crashPoint: round.status === 'CRASHED' ? round.crash_point : null,
    totalBets: round.total_bets_milli / config.creditsScale,
    totalPayouts: round.total_payouts_milli / config.creditsScale,
    pausedByAdmin: gamePaused || pauseRequested,
    bets
  };
}
function createNextRound() {
  const now = Date.now();
  const code = crypto.randomBytes(5).toString('hex').toUpperCase();
  const result = statements.createRound.run(code, now, now + config.bettingSeconds * 1000);
  currentRound = statements.roundById.get(result.lastInsertRowid);
}
function finishRound(round, point, now = Date.now()) {
  const tx = db.transaction(() => {
    for (const bet of statements.activeBets.all(round.id)) {
      db.prepare("UPDATE bets SET status='LOST' WHERE id=? AND status='ACTIVE'").run(bet.id);
    }
    statements.setCrashed.run(point, now, round.id);
  });
  tx();
  currentRound = statements.roundById.get(round.id);
}
function tick() {
  if (gamePaused) return;
  const now = Date.now();
  if (!currentRound) {
    const existing = statements.activeRound.get();
    if (existing) currentRound = existing;
    else createNextRound();
  }
  if (currentRound.status === 'BETTING' && now >= currentRound.betting_ends_at) {
    statements.setFlying.run(currentRound.id);
    currentRound = statements.roundById.get(currentRound.id);
    currentRound._secretCrash = crashPoint();
  }
  if (currentRound.status === 'FLYING') {
    const m = multiplierAt(currentRound, now);
    if (!currentRound._secretCrash) currentRound._secretCrash = crashPoint();
    // Auto-cash-out settles at the selected threshold, only if the round reaches it.
    for (const bet of statements.activeBets.all(currentRound.id)) {
      if (bet.auto_cashout && m >= bet.auto_cashout && bet.auto_cashout < currentRound._secretCrash) {
        try { cashoutTx(bet, bet.user_id, bet.auto_cashout); } catch (_) { /* another phase transition won the race */ }
      }
    }
    if (m >= currentRound._secretCrash) finishRound(currentRound, currentRound._secretCrash, now);
  }
  if (currentRound.status === 'CRASHED' && now - currentRound.crashed_at >= config.resultSeconds * 1000) {
    if (pauseRequested) gamePaused = true;
    else createNextRound();
  }
}
function start() {
  if (timer) return;
  const existing = statements.activeRound.get();
  if (existing && existing.status === 'FLYING') {
    // A process restart cannot restore a hidden in-memory crash point: close safely.
    finishRound(existing, crashPoint());
  }
  currentRound = statements.activeRound.get();
  timer = setInterval(tick, 50);
  tick();
}
function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}
function getState(userId = null) {
  tick();
  if (!currentRound) return null;
  const secretCrash = currentRound._secretCrash;
  const round = statements.roundById.get(currentRound.id);
  if (secretCrash) round._secretCrash = secretCrash;
  currentRound = round;
  return publicRound(round, Date.now(), userId);
}
function bet(userId, stake, autoCashout) {
  tick();
  if (!currentRound) throw new Error('Round is not ready');
  const round = statements.roundById.get(currentRound.id);
  if (round.status !== 'BETTING' || Date.now() >= round.betting_ends_at) throw new Error('Betting is closed');
  const stakeMilli = creditsToMilli(stake);
  if (!Number.isSafeInteger(stakeMilli) || stakeMilli < config.minBetMilli || stakeMilli > config.maxBetMilli) {
    throw new Error(`Bet must be between ${config.minBet} and ${config.maxBet} demo credits (up to 3 decimal places)`);
  }
  let auto = null;
  if (autoCashout !== null && autoCashout !== undefined && autoCashout !== '') {
    const value = Number(autoCashout);
    if (!Number.isFinite(value) || value < 1.01 || value > config.maxMultiplier) {
      throw new Error('Auto cash-out value is outside the allowed range');
    }
    auto = Math.round(value * 1000) / 1000;
  }
  const user = placeBetTx(round, userId, stakeMilli, auto);
  return { user, state: getState(userId) };
}
function cashout(userId) {
  tick();
  if (!currentRound) throw new Error('Round is not ready');
  const round = statements.roundById.get(currentRound.id);
  if (round.status !== 'FLYING') throw new Error('The round is not flying');
  const bet = statements.getBet.get(round.id, userId);
  if (!bet || bet.status !== 'ACTIVE') throw new Error('No active bet to cash out');
  const multiplier = multiplierAt(round);
  if (currentRound._secretCrash && multiplier >= currentRound._secretCrash) throw new Error('Too late — the plane has crashed');
  const result = cashoutTx(bet, userId, multiplier);
  return {
    payout: result.payout / config.creditsScale,
    balance: result.balanceMilli / config.creditsScale,
    multiplier,
    state: getState(userId)
  };
}
function history(limit = 12) {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 12)));
  return db.prepare(`SELECT round_code AS code, crash_point AS crashPoint,
    total_bets_milli / ? AS totalBets, total_payouts_milli / ? AS totalPayouts,
    datetime(crashed_at/1000,'unixepoch') AS time
    FROM rounds WHERE status='CRASHED' ORDER BY id DESC LIMIT ?`).all(config.creditsScale, config.creditsScale, safeLimit);
}
function setAdminPause(paused) {
  if (paused) {
    pauseRequested = true;
    tick();
  } else {
    pauseRequested = false;
    gamePaused = false;
    if (currentRound?.status === 'CRASHED' && Date.now() - currentRound.crashed_at >= config.resultSeconds * 1000) createNextRound();
  }
  return { pausedByAdmin: gamePaused || pauseRequested, state: getState() };
}
function overview() {
  const users = db.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(is_active),0) AS active FROM users WHERE role='player'").get();
  const rounds = db.prepare('SELECT COUNT(*) AS total FROM rounds').get();
  const issued = db.prepare("SELECT value FROM game_settings WHERE key='total_issued_milli'").get().value;
  const reserve = statements.getReserve.get().value;
  const committed = reservedPayoutMilli();
  const usersBalance = db.prepare('SELECT COALESCE(SUM(credits_milli),0) AS total FROM users').get().total;
  return {
    users,
    rounds,
    credits: { total: usersBalance / config.creditsScale },
    reserve: reserve / config.creditsScale,
    reservedLiability: committed / config.creditsScale,
    availableReserve: Math.max(0, reserve - committed) / config.creditsScale,
    totalIssued: issued / config.creditsScale,
    integrityOk: usersBalance + reserve === issued,
    recent: history(10),
    game: { pausedByAdmin: gamePaused || pauseRequested, state: getState()?.state || 'BETTING' }
  };
}
module.exports = { start, stop, getState, bet, cashout, history, setAdminPause, overview, reservedPayoutMilli, config };
