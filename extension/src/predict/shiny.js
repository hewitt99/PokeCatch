(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});
  const SCAN = 100000;
  const SHOW = 20;

  function regionOfSave(S) {
    const N = PCWR.bridge.ns();
    try {
      const ch = S?.adv?.chapter | 0;
      const key = PCWR.bridge.regionOfCh(ch);
      const reg = (N.STORY.REGIONS || []).find((r) => r.key === key);
      return reg || (key ? { key, name: key, dex: null } : null);
    } catch {
      return null;
    }
  }

  /** Prefer Game.shinyRate (native ×2); else living-dex helper. */
  function dexComplete(_S, region) {
    return !!PCWR.predictDex?.livingDexComplete?.(region);
  }

  function naturalRateOf(region) {
    try {
      const key = region?.key || region;
      const r = PCWR.predictDex?.shinyBaseRate?.(key);
      if (r > 0) return Math.min(1, r);
    } catch {}
    return (dexComplete(null, region) ? 2 : 1) / 2048;
  }

  function buffMult(S, family, now) {
    const buff = S?.buffs?.[family];
    if (!buff || !(buff.until > now)) return 1;
    if (family === 'shiny') return buff.key === 'starf-berry' ? 2 : 1;
    return 1;
  }

  function predictShiny(opts = {}) {
    const rng = PCWR.predictRng;
    const S = opts.state || rng.saveState();
    const now = opts.now || Date.now();
    if (!S?.trainer || S.trainer.id == null || S.trainer.since == null) {
      return { status: 'unknown', reason: '还读不到存档，请先进入游戏冒险。' };
    }
    const region = regionOfSave(S);
    const cursor = rng.wildCursor(S);
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      return { status: 'unknown', reason: '野外遭遇计数异常，请刷新游戏后再试。', cursor };
    }
    const naturalRate = region ? naturalRateOf(region) : 1 / 2048;
    const complete = naturalRate >= (2 / 2048) * 0.99;
    const boostedRate = Math.min(1, naturalRate * 2);
    const natural = [];
    const boosted = [];
    const berryOnly = [];
    const limit = cursor + SCAN;
    for (let index = cursor; index < limit; index++) {
      const roll = rng.fixedRoll(S, 'wild', index, 0);
      if (roll < boostedRate) {
        const hit = { index, remaining: index - cursor + 1, roll };
        const isNatural = roll < naturalRate;
        if (boosted.length < SHOW) boosted.push(hit);
        if (isNatural && natural.length < SHOW) natural.push(hit);
        if (!isNatural && berryOnly.length < SHOW) berryOnly.push(hit);
      }
      if (
        natural.length >= SHOW &&
        boosted.length >= SHOW &&
        berryOnly.length >= SHOW
      ) {
        break;
      }
    }

    const nextNatural = natural[0] || null;
    const nextBoosted = boosted[0] || null;
    const nextBerryOnly = berryOnly[0] || null;
    // Tip: don't burn starf until after the next natural if berry-only is later.
    let tip = '';
    if (nextNatural && nextBerryOnly) {
      if (nextBerryOnly.remaining > nextNatural.remaining) {
        tip = `建议：先不用急着续星桃。大约 ${nextNatural.remaining} 场内下一只是「不吃也会闪」；吃星桃多出来的机会大约在 ${nextBerryOnly.remaining} 场后，过了自然闪再开星桃更省。`;
      } else {
        tip = `建议：现在开星桃有用——大约 ${nextBerryOnly.remaining} 场后有一只「只有吃星桃才会闪」，比下一只自然闪（约 ${nextNatural.remaining} 场）更近。`;
      }
    } else if (nextNatural && !nextBerryOnly) {
      tip = `建议：近期算到的都是自然闪，星桃暂时挤不出更早的场次；下一只自然闪约 ${nextNatural.remaining} 场后。`;
    } else if (!nextNatural && nextBerryOnly) {
      tip = `建议：近期没有自然闪，想更早遇到就开星桃；星桃专属下一场约 ${nextBerryOnly.remaining} 场后。`;
    }

    return {
      status: 'ready',
      cursor,
      regionKey: region?.key || null,
      regionName: region
        ? PCWR.bridge.regionName(region.key || region)
        : '',
      dexComplete: complete,
      /** Ordinary wild only; eggs / legend zones / events / raids are not ×2 here. */
      naturalRate,
      boostedRate,
      rateLabel: complete ? '1/1024' : '1/2048',
      shinyBuff: buffMult(S, 'shiny', now),
      natural,
      boosted,
      berryOnly,
      nextNatural,
      nextBoosted,
      nextBerryOnly,
      tip,
      note: complete
        ? '当前冒险地区已达成全收集：普通野外异色按 1/1024（地区加成，不跨区叠加）。蛋、传说区域、活动、团体战不享受。'
        : '当前冒险地区未达成全收集：普通野外异色按 1/2048。集齐该区每种持有（含幻兽）后升为 1/1024。',
    };
  }

  PCWR.predictShiny = { predictShiny, SCAN };
})();
