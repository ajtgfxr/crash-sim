const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RETURN_RATE, MAX_MULTIPLIER, GROWTH_RATE, multiplierAt,
  crashFromSample, creditsToMilli, payoutMilli
} = require('../src/math');

test('source defaults preserve a 30% house edge and 25x cap', () => {
  assert.equal(RETURN_RATE, 0.70);
  assert.equal(MAX_MULTIPLIER, 25);
  assert.ok(Math.abs((1 - RETURN_RATE) - 0.30) < 1e-12);
});

test('multiplier begins at 1.000x and grows exponentially at 0.14/sec', () => {
  assert.equal(multiplierAt(1000, 1000), 1);
  assert.equal(multiplierAt(1000, 2000), Math.floor(Math.exp(GROWTH_RATE) * 1000) / 1000);
});

test('multiplier is capped at 25x', () => {
  assert.equal(multiplierAt(0, 1000000), 25);
});

test('crash point matches RETURN_RATE/sample and rounds down to milli-multiplier', () => {
  assert.equal(crashFromSample(0.5), 1.4);
  assert.equal(crashFromSample(0.25), 2.8);
  assert.equal(crashFromSample(0.01), 25);
});

test('crash point never falls below 1x, including the instant-crash region', () => {
  assert.equal(crashFromSample(0.9), 1);
  assert.equal(crashFromSample(0.7), 1);
});

test('invalid random samples and settings are rejected', () => {
  for (const sample of [0, 1, -1, NaN, Infinity]) assert.throws(() => crashFromSample(sample), RangeError);
  assert.throws(() => crashFromSample(0.5, 0), RangeError);
  assert.throws(() => crashFromSample(0.5, 0.7, 0.5), RangeError);
});

test('credits are represented in thousandths and non-positive values are invalid', () => {
  assert.equal(creditsToMilli('12.345'), 12345);
  assert.equal(creditsToMilli(5), 5000);
  assert.equal(creditsToMilli('1.0001'), 0);
  assert.equal(creditsToMilli(0), 0);
  assert.equal(creditsToMilli('not-a-number'), 0);
});

test('payout uses integer milli arithmetic, matching Godot rounding', () => {
  assert.equal(payoutMilli(100000, 1.234), 123400);
  assert.equal(payoutMilli(25000, 1.203), 30075);
  assert.equal(payoutMilli(100000, 0), 0);
});
