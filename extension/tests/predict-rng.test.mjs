import assert from 'node:assert/strict';
import test from 'node:test';

/** Mirror of extension/src/predict/rng.js hash53 for offline checks. */
function hash53(text) {
  let first = 1779033703 ^ ((24348 << 16) | 41597);
  let second = 3144134277 ^ ((15337 << 16) | 49222);
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 2654435761);
    second = Math.imul(second ^ code, 1597334677);
  }
  first =
    Math.imul(first ^ (first >>> 16), 2246822507) ^
    Math.imul(second ^ (second >>> 13), 3266489909);
  second =
    Math.imul(second ^ (second >>> 16), 2246822507) ^
    Math.imul(first ^ (first >>> 13), 3266489909);
  return (4294967296 * (2097151 & second) + (first >>> 0)) / 9007199254740992;
}

function fixedRoll(trainer, domain, index, draw = 0) {
  return hash53(`${trainer}|${domain}|${index}|${draw}`);
}

test('hash53 is deterministic in [0,1)', () => {
  const a = hash53('1:2|wild|0|0');
  const b = hash53('1:2|wild|0|0');
  assert.equal(a, b);
  assert.ok(a >= 0 && a < 1);
});

test('fixedRoll domains diverge', () => {
  const tr = '100:abc';
  const wild = fixedRoll(tr, 'wild', 10, 0);
  const catchR = fixedRoll(tr, 'wildcatch', 10, 0);
  const fossil = fixedRoll(tr, 'fossil', 10, 0);
  assert.notEqual(wild, catchR);
  assert.notEqual(wild, fossil);
});

test('catch rolls use four draws', () => {
  const tr = '100:abc';
  const rolls = [0, 1, 2, 3].map((d) => fixedRoll(tr, 'wildcatch', 42, d));
  assert.equal(new Set(rolls).size, 4);
});
