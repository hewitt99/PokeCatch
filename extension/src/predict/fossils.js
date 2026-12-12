(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});
  const SCAN = 50000;
  const SHOW = 15;

  function rules() {
    return PCWR.fossilTables?.FOSSIL_RULES || { baseRate: 1 / 2048 };
  }

  function speciesList() {
    return PCWR.fossilTables?.FOSSIL_SPECIES || [];
  }

  function ownedSet() {
    return PCWR.predictDex?.livingOwnedIds?.() || new Set();
  }

  function dexCompleteRegion(owned, regKey) {
    return !!PCWR.predictDex?.livingDexComplete?.(regKey, owned);
  }

  function predictFossils(opts = {}) {
    const rng = PCWR.predictRng;
    const S = opts.state || rng.saveState();
    if (!S?.trainer) {
      return { status: 'unknown', reason: '等待有效训练家。' };
    }
    const cursor = rng.fossilCursor(S);
    const base = rules().baseRate || 1 / 2048;
    const upcoming = [];
    for (let index = cursor; index < cursor + SCAN; index++) {
      const roll = rng.fixedRoll(S, 'fossil', index, 0);
      if (roll < base * 2) {
        upcoming.push({
          index,
          remaining: index - cursor + 1,
          roll,
          shinyAtBase: roll < base,
          shinyIfDex: roll < base * 2,
        });
        if (upcoming.length >= SHOW) break;
      }
    }

    const batches = [];
    const slots = Array.isArray(S.under?.slots) ? S.under.slots : [];
    let claimIndex = cursor;
    const owned = ownedSet(S);
    for (let si = 0; si < slots.length; si++) {
      const slot = slots[si];
      const loot = Array.isArray(slot?.res?.loot) ? slot.res.loot : [];
      const done =
        slot?.recalled != null ||
        (Number.isFinite(slot?.end) && Date.now() >= slot.end);
      const fossils = [];
      for (let fi = 0; fi < loot.length; fi++) {
        if (!Array.isArray(loot[fi])) continue;
        for (const fossil of loot[fi]) {
          if (fossil?.k !== 'fossil') continue;
          const def = speciesList().find(
            (e) =>
              e.id === fossil.id &&
              e.region === fossil.reg &&
              e.level === fossil.lv,
          );
          const row = {
            floor: fi + 1,
            id: fossil.id ?? null,
            name: fossil.id != null ? PCWR.bridge.monName(fossil.id) : '未知',
            reg: fossil.reg,
            level: fossil.lv,
            valid: !!def,
            shiny: null,
            remaining: null,
            index: null,
          };
          if (def && done) {
            const roll = rng.fixedRoll(S, 'fossil', claimIndex, 0);
            const p = base * (dexCompleteRegion(owned, fossil.reg) ? 2 : 1);
            row.shiny = roll < p;
            row.index = claimIndex;
            row.remaining = claimIndex - cursor + 1;
            claimIndex++;
            owned.add(fossil.id);
          }
          fossils.push(row);
        }
      }
      if (fossils.length) {
        batches.push({
          slot: si,
          bay: slot?.bay ?? null,
          status: done ? 'ready' : 'exploring',
          fossils,
        });
      }
    }
    return {
      status: 'ready',
      cursor,
      next: upcoming[0] || null,
      upcoming,
      batches,
      note:
        '领化石时才判定闪不闪：抽数事先定好；门槛看领取瞬间「该化石所属地区」是否已达成全收集持有（未达成 1/2048，达成 1/1024）。只加成化石复活与对应地区普通野外，不跨区叠加；蛋/传说区/活动/团体战不享受。',
    };
  }

  PCWR.predictFossils = { predictFossils };
})();
