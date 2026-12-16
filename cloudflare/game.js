const SCALE = 1000;
const RETURN_RATE = 0.70;
const GROWTH_RATE = 0.14;
const MAX_MULTIPLIER = 25;
const BETTING_MS = 6300;
const RESULT_MS = 2500;

const statement = (db, sql, values = []) => db.prepare(sql).bind(...values);
const first = (db, sql, values = []) => statement(db, sql, values).first();
const all = async (db, sql, values = []) => (await statement(db, sql, values).all()).results || [];

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function crashPoint() {
  const word = new Uint32Array(1);
  crypto.getRandomValues(word);
  const sample = (word[0] + 1) / 4294967297;
  return Math.max(1, Math.floor(Math.min(MAX_MULTIPLIER, RETURN_RATE / sample) * SCALE) / SCALE);
}

export function multiplierAt(startedAt, now) {
  const elapsed = Math.max(0, (now - startedAt) / 1000);
  return Math.floor(Math.min(MAX_MULTIPLIER, Math.exp(GROWTH_RATE * elapsed)) * SCALE) / SCALE;
}

function payoutMilli(stakeMilli, multiplier) {
  return Math.floor(stakeMilli * Math.round(multiplier * SCALE) / SCALE);
}

async function settings(db) {
  const rows = await all(db, 'SELECT key, value FROM game_settings');
  return Object.fromEntries(rows.map(row => [row.key, Number(row.value)]));
}

async function activeRound(db) {
  return first(db, "SELECT * FROM rounds WHERE status IN ('BETTING', 'FLYING') ORDER BY id DESC LIMIT 1");
}

async function latestRound(db) {
  return first(db, "SELECT * FROM rounds WHERE status = 'CRASHED' ORDER BY id DESC LIMIT 1");
}

async function createRound(db, now, gameSettings) {
  if (gameSettings.paused || gameSettings.pause_requested) return;
  const code = randomHex(5);
  await statement(db, `INSERT INTO rounds(round_code, status, crash_point, started_at, betting_ends_at)
    SELECT ?, 'BETTING', ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM rounds WHERE status IN ('BETTING', 'FLYING'))
      AND (SELECT value FROM game_settings WHERE key = 'paused') = 0
      AND (SELECT value FROM game_settings WHERE key = 'pause_requested') = 0`,
    [code, crashPoint(), now, now + BETTING_MS]).run();
}

async function cashoutBet(db, bet, multiplier) {
  const payout = payoutMilli(Number(bet.stake_milli), multiplier);
  await statement(db, `UPDATE bets SET status = 'CASHED_OUT', cashout_multiplier = ?, payout_milli = ?
    WHERE id = ? AND status = 'ACTIVE'`, [multiplier, payout, bet.id]).run();
}

async function advanceRound(env, now = Date.now()) {
  const db = env.DB;
  let gameSettings = await settings(db);
  let round = await activeRound(db);

  if (!round) {
    const last = await latestRound(db);
    if (gameSettings.pause_requested && (!last || now >= Number(last.crashed_at) + RESULT_MS)) {
      await db.batch([
        statement(db, "UPDATE game_settings SET value = 1 WHERE key = 'paused'"),
        statement(db, "UPDATE game_settings SET value = 0 WHERE key = 'pause_requested'")
      ]);
      gameSettings = await settings(db);
    }
    if (gameSettings.pause_requested && last && now < Number(last.crashed_at) + RESULT_MS) {
      return { round: last, settings: gameSettings, nextAlarmAt: Number(last.crashed_at) + RESULT_MS };
    }
    if (!gameSettings.paused && !gameSettings.pause_requested) {
      if (last && now < Number(last.crashed_at) + RESULT_MS) {
        return { round: last, settings: gameSettings, nextAlarmAt: Number(last.crashed_at) + RESULT_MS };
      }
      try { await createRound(db, now, gameSettings); } catch (error) {
        // Another request/alarm may have created the singleton active round first.
        if (!String(error?.message || error).toLowerCase().includes('unique')) throw error;
      }
      round = await activeRound(db);
    }
    if (!round) return { round: last, settings: gameSettings, nextAlarmAt: null };
  }

  if (round.status === 'BETTING' && now >= Number(round.betting_ends_at)) {
    await statement(db, "UPDATE rounds SET status = 'FLYING' WHERE id = ? AND status = 'BETTING'", [round.id]).run();
    round = await first(db, 'SELECT * FROM rounds WHERE id = ?', [round.id]);
  }

  if (round?.status === 'FLYING') {
    const crashAt = Number(round.betting_ends_at) + Math.log(Number(round.crash_point)) / GROWTH_RATE * 1000;
    const currentMultiplier = multiplierAt(Number(round.betting_ends_at), now);
    const bets = await all(db, `SELECT id, stake_milli, auto_cashout FROM bets
      WHERE round_id = ? AND status = 'ACTIVE' AND auto_cashout IS NOT NULL ORDER BY id`, [round.id]);

    // Settle every eligible auto-exit at its configured threshold, even if an alarm ran late.
    for (const bet of bets) {
      const threshold = Number(bet.auto_cashout);
      const thresholdAt = Number(round.betting_ends_at) + Math.log(threshold) / GROWTH_RATE * 1000;
      if (threshold < Number(round.crash_point) && now >= thresholdAt) {
        await cashoutBet(db, bet, threshold);
      }
    }

    if (now >= crashAt || currentMultiplier >= Number(round.crash_point)) {
      const crashedAt = Math.min(now, crashAt);
      await db.batch([
        statement(db, "UPDATE rounds SET status = 'CRASHED', crashed_at = ? WHERE id = ? AND status = 'FLYING'", [crashedAt, round.id]),
        statement(db, `UPDATE bets SET status = 'LOST' WHERE round_id = ? AND status = 'ACTIVE'
          AND EXISTS (SELECT 1 FROM rounds WHERE id = ? AND status = 'CRASHED')`, [round.id, round.id])
      ]);
      round = await first(db, 'SELECT * FROM rounds WHERE id = ?', [round.id]);
    }
  }

  if (round?.status === 'CRASHED' && now >= Number(round.crashed_at) + RESULT_MS) {
    gameSettings = await settings(db);
    if (gameSettings.pause_requested) {
      await db.batch([
        statement(db, "UPDATE game_settings SET value = 1 WHERE key = 'paused'"),
        statement(db, "UPDATE game_settings SET value = 0 WHERE key = 'pause_requested'")
      ]);
      gameSettings = await settings(db);
      round = await latestRound(db);
    } else if (!gameSettings.paused) {
      try { await createRound(db, now, gameSettings); } catch (error) {
        if (!String(error?.message || error).toLowerCase().includes('unique')) throw error;
      }
      round = await activeRound(db) || await latestRound(db);
    }
  }

  gameSettings = await settings(db);
  let nextAlarmAt = null;
  if (round?.status === 'BETTING') {
    nextAlarmAt = Number(round.betting_ends_at);
  } else if (round?.status === 'FLYING') {
    const crashAt = Number(round.betting_ends_at) + Math.log(Number(round.crash_point)) / GROWTH_RATE * 1000;
    const bets = await all(db, `SELECT auto_cashout FROM bets
      WHERE round_id = ? AND status = 'ACTIVE' AND auto_cashout IS NOT NULL`, [round.id]);
    const events = [crashAt, ...bets
      .map(bet => Number(bet.auto_cashout))
      .filter(threshold => threshold > 1 && threshold < Number(round.crash_point))
      .map(threshold => Number(round.betting_ends_at) + Math.log(threshold) / GROWTH_RATE * 1000)]
      .filter(time => time > now + 25);
    nextAlarmAt = events.length ? Math.min(...events) : Math.max(now + 50, crashAt);
  } else if (round?.status === 'CRASHED' && !gameSettings.paused) {
    nextAlarmAt = Math.max(now + 50, Number(round.crashed_at) + RESULT_MS);
  }

  return { round, settings: gameSettings, nextAlarmAt };
}

export async function syncGame(env, now = Date.now()) {
  return advanceRound(env, now);
}

export function publicRound(round, now, userId, paused, pauseRequested, bets = []) {
  if (!round) return null;
  const stopped = !!paused && round.status === 'CRASHED';
  const state = stopped ? 'STOPPED' : round.status;
  return {
    id: Number(round.id),
    code: round.round_code,
    state,
    serverTime: now,
    bettingEndsAt: Number(round.betting_ends_at),
    startedAt: Number(round.started_at),
    multiplier: state === 'FLYING' ? multiplierAt(Number(round.betting_ends_at), now) : 1,
    crashPoint: round.status === 'CRASHED' ? Number(round.crash_point) : null,
    totalBets: Number(round.total_bets_milli) / SCALE,
    totalPayouts: Number(round.total_payouts_milli) / SCALE,
    pausedByAdmin: !!paused || !!pauseRequested,
    bets: bets.map(bet => ({
      displayId: bet.display_id,
      isMe: userId != null && Number(bet.user_id) === Number(userId),
      stake: Number(bet.stake_milli) / SCALE,
      status: bet.status,
      cashoutMultiplier: bet.cashout_multiplier == null ? null : Number(bet.cashout_multiplier),
      payout: Number(bet.payout_milli) / SCALE
    }))
  };
}
