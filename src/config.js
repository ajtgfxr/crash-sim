require('dotenv').config();
const path = require('node:path');
const { CREDITS_SCALE, RETURN_RATE, GROWTH_RATE, MAX_MULTIPLIER } = require('./math');

function number(name, fallback, min, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: expected a number between ${min} and ${max}`);
  }
  return value;
}

const sessionSecret = process.env.SESSION_SECRET || 'development-only-change-this-secret-before-deploying';
if (process.env.NODE_ENV === 'production' && sessionSecret.length < 32) {
  throw new Error('SESSION_SECRET must contain at least 32 characters in production');
}
const startingCredits = number('STARTING_CREDITS', 5000, 0.001, 100000000);
const minBet = number('MIN_BET', 5, 0.001, 1000000);
const maxBet = number('MAX_BET', 5000, 0.001, 100000000);
if (maxBet < minBet) throw new Error('MAX_BET must be greater than or equal to MIN_BET');
const returnRate = process.env.RETURN_RATE !== undefined
  ? number('RETURN_RATE', RETURN_RATE, 0.01, 1)
  : process.env.HOUSE_EDGE !== undefined
    ? 1 - number('HOUSE_EDGE', 1 - RETURN_RATE, 0, 0.99)
    : RETURN_RATE;

module.exports = {
  port: number('PORT', 3000, 1, 65535),
  sessionSecret,
  dbFile: path.resolve(process.env.DB_FILE || './data/crash-simulator.sqlite'),
  creditsScale: CREDITS_SCALE,
  startingCredits,
  startingCreditsMilli: Math.round(startingCredits * CREDITS_SCALE),
  minBet,
  minBetMilli: Math.round(minBet * CREDITS_SCALE),
  maxBet,
  maxBetMilli: Math.round(maxBet * CREDITS_SCALE),
  bettingSeconds: number('BETTING_SECONDS', 6.3, 3, 60),
  resultSeconds: number('RESULT_SECONDS', 2.5, 1, 30),
  returnRate,
  houseEdge: 1 - returnRate,
  growthRate: GROWTH_RATE,
  maxMultiplier: number('MAX_MULTIPLIER', MAX_MULTIPLIER, 1, 1000),
  reserveSeedMilli: 1000000 * CREDITS_SCALE
};
