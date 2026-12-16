const CREDITS_SCALE = 1000;
const RETURN_RATE = 0.70;
const GROWTH_RATE = 0.14;
const MAX_MULTIPLIER = 25;

function multiplierAt(startedAt, now = Date.now(), maxMultiplier = MAX_MULTIPLIER) {
  const elapsed = Math.max(0, (now - startedAt) / 1000);
  const value = Math.min(maxMultiplier, Math.exp(GROWTH_RATE * elapsed));
  return Math.floor(value * CREDITS_SCALE) / CREDITS_SCALE;
}

// Godot source: crash = RETURN_RATE / u, where u is uniform in (0, 1].
function crashFromSample(sample, returnRate = RETURN_RATE, maxMultiplier = MAX_MULTIPLIER) {
  if (!Number.isFinite(sample) || sample <= 0 || sample >= 1) {
    throw new RangeError('sample must be between 0 and 1');
  }
  if (!Number.isFinite(returnRate) || returnRate <= 0 || returnRate > 1) {
    throw new RangeError('return rate must be greater than 0 and at most 1');
  }
  if (!Number.isFinite(maxMultiplier) || maxMultiplier < 1) {
    throw new RangeError('maximum multiplier must be at least 1');
  }
  const raw = Math.min(maxMultiplier, returnRate / sample);
  return Math.max(1, Math.floor(raw * CREDITS_SCALE) / CREDITS_SCALE);
}

function creditsToMilli(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isFinite(n) || n <= 0) return 0;
  const milli = Math.round(n * CREDITS_SCALE);
  if (!Number.isSafeInteger(milli) || Math.abs(n - milli / CREDITS_SCALE) > 1e-8) return 0;
  return milli;
}

function multiplierToMilli(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * CREDITS_SCALE);
}

function payoutMilli(stakeMilli, multiplier) {
  if (!Number.isSafeInteger(stakeMilli) || stakeMilli <= 0) return 0;
  const multiplierMilli = multiplierToMilli(multiplier);
  if (!multiplierMilli) return 0;
  return Math.floor(stakeMilli * multiplierMilli / CREDITS_SCALE);
}

module.exports = {
  CREDITS_SCALE,
  RETURN_RATE,
  GROWTH_RATE,
  MAX_MULTIPLIER,
  multiplierAt,
  crashFromSample,
  creditsToMilli,
  multiplierToMilli,
  payoutMilli
};
