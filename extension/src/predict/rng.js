(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  /** Same hash53 stream as Game.fixedRoll (trainer since:id | domain | index | draw). */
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

  function trainerKey(S) {
    const tr = S?.trainer || {};
    return `${tr.since ?? ''}:${tr.id ?? ''}`;
  }

  function fixedRoll(S, domain, index, draw = 0) {
    // Match Game.fixedRoll stream addressing (not the live RNG).
    return hash53(`${trainerKey(S)}|${domain}|${index}|${draw}`);
  }

  function saveState() {
    try {
      return PCWR.bridge.ns().Game.S;
    } catch {
      return null;
    }
  }

  function wildCursor(S) {
    if (Number.isFinite(S?.wildN)) return Math.floor(+S.wildN);
    return Math.max(0, Math.floor(+S?.stats?.battles || 0));
  }

  function fossilCursor(S) {
    return Math.max(0, Math.floor(+S?.fossilN || 0));
  }

  PCWR.predictRng = {
    hash53,
    fixedRoll,
    trainerKey,
    saveState,
    wildCursor,
    fossilCursor,
  };
})();
