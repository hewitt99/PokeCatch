(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});
  const LIMIT = 80000;

  function tables() {
    return PCWR.predictTables || {};
  }

  function count(v) {
    return Math.max(0, Math.floor(Number(v) || 0));
  }

  function gemName(key) {
    const n = tables().GEM_NAMES?.[key];
    if (n) return PCWR.bridge.t(n) || n;
    return key;
  }

  /** STONE_SPOTS use a single string; drops/challenges use string[]. */
  function placeList(at) {
    if (at == null || at === '') return [];
    if (Array.isArray(at)) return at.map(String).filter(Boolean);
    return [String(at)];
  }

  /**
   * No `at` in STONE_DROPS = anywhere (game `!G.at`).
   * Story one-shots are separate from wild farm counters.
   */
  const GEM_HINTS = {
    tyranitarite:
      '野外：任意地点打赢幼基拉斯/沙基拉斯/班基拉斯都计次（无固定道路）。主线一次性：卡洛斯 · 冠军之路 · 顶峰击败狂暴 Mega 班基拉斯可拿普通石。',
    houndoominite:
      '夜间 · 任意地点打赢戴鲁比/黑鲁加都计次（无固定道路）',
    mawilite:
      '野外：任意地点打赢大嘴娃都计次（无固定道路）。主线一次性：卡洛斯 · 连接洞窟 · 深处击败狂暴 Mega 大嘴娃可拿普通石。',
  };

  const WHEN_LABEL = {
    day: '白天',
    morning: '早晨',
    night: '夜间',
    rain: '下雨',
    storm: '暴风雨',
    blizzard: '暴风雪',
    snow: '下雪',
    gale: '大风',
    sun: '大晴天',
    fog: '起雾',
    sand: '沙暴',
    ash: '火山灰',
    breeze: '微风',
  };

  const PHASE_WHENS = new Set(['day', 'night', 'morning']);

  function whenLabel(when) {
    if (!when) return '';
    return WHEN_LABEL[when] || String(when);
  }

  function gameNow() {
    try {
      const N = PCWR.bridge.ns();
      return N.Game?.now?.() ?? N.Clock?.now?.() ?? Date.now();
    } catch {
      return Date.now();
    }
  }

  /** Daytime phases: morning 8 / day 10 / night 20 (real clock). Stones treat morning as 白天. */
  function hoursUntilPhase(when) {
    if (!when || !PHASE_WHENS.has(when)) return null;
    const d = new Date(gameNow());
    const h = d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600;
    const wantDay = when === 'day' || when === 'morning';
    if (wantDay) {
      if (h >= 8 && h < 20) return 0;
      if (h < 8) return 8 - h;
      return 24 - h + 8;
    }
    // night 20–8
    if (h >= 20 || h < 8) return 0;
    return 20 - h;
  }

  function formatEta(hours) {
    if (hours == null || !Number.isFinite(+hours)) return '';
    const h = +hours;
    if (h <= 0.02) return '';
    if (h < 1) {
      const m = Math.max(1, Math.round(h * 60));
      return `约 ${m} 分钟后`;
    }
    if (h < 10) {
      const x = Math.round(h * 10) / 10;
      return `约 ${x} 小时后`;
    }
    return `约 ${Math.round(h)} 小时后`;
  }

  /** Map STONE place key → adventure step node for WEATHER.hours. */
  function resolveAtNode(at, fallbackReg) {
    const N = PCWR.bridge.ns();
    const chapters = N.STORY?.CHAPTERS || [];
    for (const raw of placeList(at)) {
      const p = parsePlaceKey(raw);
      const place = p?.place || String(raw);
      const reg = p?.reg || fallbackReg || null;
      const tryMatch = (needReg) => {
        for (let i = 0; i < chapters.length; i++) {
          const ch = chapters[i];
          if (needReg && (ch.reg || 'kanto') !== needReg) continue;
          for (const step of ch.steps || []) {
            if (step?.name === place) return { ...step, ch: i };
          }
        }
        return null;
      };
      const hit = (reg && tryMatch(reg)) || tryMatch(null);
      if (hit) return hit;
    }
    return null;
  }

  function hoursUntilWeather(when, at, fallbackReg, live) {
    if (!when || PHASE_WHENS.has(when)) return null;
    try {
      const N = PCWR.bridge.ns();
      const W = N.WEATHER;
      if (!W?.hours) return null;
      const SLOT_MS = N.CONFIG?.WEATHER?.SLOT_MS || 36e5;
      const node =
        resolveAtNode(at, fallbackReg) ||
        (live?.nodeName
          ? {
              name: live.nodeName,
              ch: N.Game?.S?.adv?.chapter,
              bg: 'prairie',
              climate: null,
            }
          : null);
      if (!node || N.DAYTIME?.indoorNode?.(node)) return null;
      const now = gameNow();
      if (W.current?.(node) === when) return 0;
      const slots = W.hours(node, 48) || [];
      for (const sl of slots) {
        if (sl?.key !== when) continue;
        const ms = (+sl.at || 0) - now;
        if (ms <= 0) return 0;
        return ms / SLOT_MS;
      }
      return null;
    } catch {
      return null;
    }
  }

  function hoursUntilWhen(when, at, fallbackReg, live) {
    if (!when) return 0;
    if (PHASE_WHENS.has(when)) return hoursUntilPhase(when);
    return hoursUntilWeather(when, at, fallbackReg, live);
  }

  /** Next mega-raid weather window (hours). */
  function hoursUntilChallenge(key, when, at, fallbackReg) {
    try {
      const N = PCWR.bridge.ns();
      if (N.MegaChapters?.active?.(key)) return 0;
      const node =
        N.MegaChapters?.node?.(key) || resolveAtNode(at, fallbackReg);
      if (!node) return null;
      const W = N.WEATHER;
      const SLOT_MS = N.CONFIG?.WEATHER?.SLOT_MS || 36e5;
      const now = gameNow();
      const curSlot = W?.slot?.() ?? Math.floor(now / SLOT_MS);
      for (let i = 0; i < 48; i++) {
        const slotIdx = curSlot + i;
        const forced = N.MegaChapters?.weatherAt?.(node, slotIdx);
        if (!forced) continue;
        if (when && forced !== when) continue;
        if (i === 0) return 0;
        return Math.max(0, (slotIdx * SLOT_MS - now) / SLOT_MS);
      }
      // Fallback: natural weather forecast at node
      if (when && W?.hours) {
        for (const sl of W.hours(node, 48) || []) {
          if (sl?.key !== when) continue;
          return Math.max(0, ((+sl.at || 0) - now) / SLOT_MS);
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  function gemHint(keys) {
    for (const k of [].concat(keys).filter(Boolean)) {
      if (GEM_HINTS[k]) return GEM_HINTS[k];
    }
    return '';
  }

  function famNames(fam) {
    return (fam || [])
      .map((id) => {
        try {
          return PCWR.bridge.monName(id);
        } catch {
          return '';
        }
      })
      .filter(Boolean);
  }

  /** Mirror game Adventure fa(): outdoor day/night + weather tags. */
  function liveFarmContext() {
    try {
      const N = PCWR.bridge.ns();
      const adv = N.Game?.S?.adv;
      const node = adv?.nodes?.[adv.node] || null;
      const reg = adv != null ? PCWR.bridge.regionOfCh(adv.chapter) : '';
      const tags = new Set();
      let indoor = false;
      let phaseKey = '';
      const DT = N.DAYTIME;
      if (DT) {
        indoor = !!DT.indoorNode?.(node);
        const pk = DT.phase?.()?.key || '';
        phaseKey = pk === 'morning' ? 'day' : pk;
        if (!indoor && pk) {
          tags.add(pk === 'morning' ? 'day' : pk);
          try {
            const probe = node?.special
              ? { ...node, bg: 'prairie', climate: null }
              : node;
            const w = N.WEATHER?.current?.(probe);
            if (w) tags.add(w);
          } catch {
            /* weather optional */
          }
        }
      }
      return {
        node,
        nodeName: node?.name || '',
        reg: reg || '',
        tags,
        indoor,
        phaseKey,
        phaseLabel: whenLabel(phaseKey) || (indoor ? '室内' : ''),
        hereLabel: PCWR.place.liveWhere?.() || '',
      };
    } catch {
      return {
        node: null,
        nodeName: '',
        reg: '',
        tags: new Set(),
        indoor: true,
        phaseKey: '',
        phaseLabel: '',
        hereLabel: '',
      };
    }
  }

  /** Same match as game Mega.drop place check. */
  function atListedPlace(at, nodeName, reg) {
    const list = placeList(at);
    if (!list.length) return null;
    if (!nodeName) return false;
    return list.some((raw) => {
      const p = parsePlaceKey(raw);
      const place = p?.place || String(raw);
      return (
        place === nodeName ||
        String(raw) === nodeName ||
        String(raw) === `${reg}:${nodeName}` ||
        (!!p?.reg && p.reg === reg && place === nodeName)
      );
    });
  }

  function whenOk(when, ctx) {
    if (!when) return true;
    if (ctx.indoor) return false;
    return ctx.tags.has(when);
  }

  function farmStatus(opts) {
    const {
      unlocked,
      complete,
      kind,
      when,
      at,
      key,
      wait,
      live,
      reg,
    } = opts;
    const wLab = whenLabel(when);
    if (!unlocked) {
      return {
        now: false,
        timeOk: false,
        placeOk: null,
        badge: '',
        detail: '未解锁超级石',
        etaHours: null,
        etaLabel: '',
      };
    }
    if (complete) {
      return {
        now: false,
        timeOk: false,
        placeOk: null,
        badge: '',
        detail: '',
        etaHours: null,
        etaLabel: '',
      };
    }
    if (kind === 'challenge') {
      let active = false;
      try {
        active = !!PCWR.bridge.ns().MegaChapters?.active?.(key);
      } catch {
        active = false;
      }
      const etaHours = active
        ? 0
        : hoursUntilChallenge(key, when, at, reg);
      const etaLabel = formatEta(etaHours);
      return {
        now: active,
        timeOk: active,
        placeOk: active,
        badge: active ? '现在可刷' : etaLabel || '天气未开放',
        detail: active
          ? '超级团体战当前已在对应章节开放'
          : etaLabel
            ? `${etaLabel}可刷${wLab ? `「${wLab}」` : ''}团体战`
            : '需对应天气窗口才会在章节出现',
        etaHours: active ? 0 : etaHours,
        etaLabel: active ? '' : etaLabel,
      };
    }
    const timeOk = whenOk(when, live);
    const placeOk = atListedPlace(at, live.nodeName, live.reg);
    const etaHours = timeOk
      ? 0
      : hoursUntilWhen(when, at, reg, live);
    const etaLabel = formatEta(etaHours);

    if (kind === 'spot' && wait) {
      const here = placeOk === true;
      return {
        now: here,
        timeOk: true,
        placeOk,
        badge: here ? '现在可捡' : '已刷出·去地点捡',
        detail: here ? '石已刷出，当前就在地点' : '石已刷出，请到地点拾取',
        etaHours: 0,
        etaLabel: '',
      };
    }

    // Unified status line for 时段到了 / 未到 / 无固定地点
    const etaBit = etaLabel ? `${etaLabel}可刷${wLab ? `「${wLab}」` : ''}` : '';
    const whenBit = wLab ? `「${wLab}」` : '';

    if (placeOk === null) {
      // No fixed road: anywhere counts when time matches
      let badge;
      let detail;
      if (timeOk && !when) {
        badge = '条件宽松';
        detail = '无固定地点 · 任意处打赢目标精灵即计次（见地点说明）';
      } else if (timeOk) {
        badge = '时段到了';
        detail = `时段${whenBit}已到 · 无固定地点，任意处打赢目标精灵即计次`;
      } else {
        badge = etaLabel || '时段未到';
        detail = etaBit
          ? `${etaBit} · 无固定地点，到时任意处可刷`
          : `需${whenBit} · 无固定地点`;
      }
      return {
        now: timeOk && !when,
        timeOk,
        placeOk,
        badge,
        detail,
        etaHours: timeOk ? 0 : etaHours,
        etaLabel: timeOk ? '' : etaLabel,
      };
    }
    if (timeOk && placeOk) {
      return {
        now: true,
        timeOk: true,
        placeOk: true,
        badge: '现在可刷',
        detail: '时段与地点都满足，打赢目标精灵即计 1 次',
        etaHours: 0,
        etaLabel: '',
      };
    }
    if (timeOk && !placeOk) {
      return {
        now: false,
        timeOk: true,
        placeOk: false,
        badge: '时段到了',
        detail: when
          ? `时段${whenBit}已到 · 请到指定地点再刷`
          : '请到指定地点再刷',
        etaHours: 0,
        etaLabel: '',
      };
    }
    if (!timeOk && placeOk) {
      return {
        now: false,
        timeOk: false,
        placeOk: true,
        badge: etaLabel || '已在地点',
        detail: etaBit
          ? `已在地点 · ${etaBit}`
          : when
            ? `已在地点 · 需等到${whenBit}`
            : '已在地点',
        etaHours,
        etaLabel,
      };
    }
    return {
      now: false,
      timeOk: false,
      placeOk: false,
      badge: etaLabel || '条件未到',
      detail: etaBit
        ? `${etaBit} · 且到指定地点`
        : when
          ? `需${whenBit}且到指定地点`
          : '请到指定地点',
      etaHours,
      etaLabel,
    };
  }

  function dropRules(definition, kind) {
    const bits = [];
    if (kind === 'single') {
      const names = famNames(definition.fam);
      if (definition.when) bits.push(whenLabel(definition.when));
      bits.push(placeList(definition.at).length ? '在指定地点' : '任意地点');
      if (names.length) bits.push(`打赢 ${names.join('/')}`);
      bits.push('抓不抓都算 1 次有效');
      return bits.join(' · ');
    }
    if (kind === 'spot') {
      if (definition.when) bits.push(whenLabel(definition.when));
      bits.push('到地点触发定点检测（约每 15 场战斗）');
      return bits.join(' · ');
    }
    if (kind === 'challenge') {
      if (definition.when) bits.push(`天气：${whenLabel(definition.when)}`);
      bits.push('章节出现超级团体战后挑战');
      return bits.join(' · ');
    }
    return '';
  }

  /**
   * Adventure sidebar chapter first (徽章/章节名), then spot; road only as hint.
   * Key = `region:FrenchCatalogName` or bare catalog name when unique.
   */
  const PLACE_FIND = {
    'kanto:Forêt de Jade': { chapter: '灰色徽章', spot: '常青森林' },
    'kanto:Pont Pépite': { chapter: '蓝色徽章', spot: '金球大桥' },
    'kanto:Tour Pokémon': { chapter: '粉红徽章', spot: '宝可梦塔' },
    'kanto:Route 1': { chapter: '灰色徽章', spot: '真新镇—常青市', road: '1号道路' },
    'kanto:Route 2': { chapter: '灰色徽章', spot: '常青市—深灰市', road: '2号道路' },
    'kanto:Route 3': { chapter: '蓝色徽章', spot: '深灰市往月见山', road: '3号道路' },
    'kanto:Route 9': { chapter: '彩虹徽章', spot: '岩山隧道—紫苑镇', road: '9号道路' },
    'Route 12-13': { reg: 'kanto', chapter: '粉红徽章', spot: '紫苑镇—浅红市', road: '12–13号道路' },
    'Parc Safari': { reg: 'kanto', chapter: '粉红徽章', spot: '狩猎地带' },
    'johto:Parc Naturel': { chapter: '雾徽章', spot: '自然公园' },
    "johto:Phare d'Oliville": { chapter: '钢铁徽章', spot: '浅葱灯塔' },
    'johto:Route 33': { chapter: '昆虫徽章', spot: '连接洞窟—桧皮镇', road: '33号道路' },
    'johto:Route 42': { chapter: '愤怒之湖', spot: '满金市—擂钵山', road: '42号道路' },
    'Lac Colère': { reg: 'johto', chapter: '愤怒之湖', spot: '卡吉镇附近' },
    'hoenn:Grotte Granite': { chapter: '拳头徽章', spot: '石之洞窟' },
    'hoenn:Sommet du Mont Mémoria': { chapter: '送神山', spot: '送神山山顶' },
    'Sommet du Mont Mémoria': { reg: 'hoenn', chapter: '送神山', spot: '送神山山顶' },
    'hoenn:Route 101': { chapter: '原石徽章', spot: '未白镇—古辰镇', road: '101号道路' },
    'hoenn:Routes 102-103': { chapter: '原石徽章', spot: '古辰镇—橙华市', road: '102–103号道路' },
    'hoenn:Route 104': { chapter: '原石徽章', spot: '橙华市—卡那兹市', road: '104号道路' },
    'hoenn:Route 112': { chapter: '热量徽章', spot: '绿荫镇—秋叶镇', road: '112号道路' },
    'hoenn:Route 119': { chapter: '羽毛徽章', spot: '天气研究所一带', road: '119号道路' },
    'Route 110': { reg: 'hoenn', chapter: '发电徽章', spot: '凯那市—紫堇市', road: '110号道路' },
    'Route 114': { reg: 'hoenn', chapter: '烟囱山', spot: '秋叶镇西侧', road: '114号道路' },
    'Route 120': { reg: 'hoenn', chapter: '羽毛徽章', spot: '天气研究所—茵郁市', road: '120号道路' },
    'Route 124': { reg: 'hoenn', chapter: '心灵徽章', spot: '绿岭市附近海路', road: '124号道路' },
    'sinnoh:Pré de Floraville': { chapter: '森林徽章', spot: '花苑花田' },
    'sinnoh:Square Paisible': { chapter: '遗迹徽章', spot: '互动广场' },
    'sinnoh:Route 209': { chapter: '铺石徽章', spot: '随意镇一带', road: '209号道路' },
    'Route 216': { reg: 'sinnoh', chapter: '冰河徽章', spot: '天冠山—雪峰市', road: '216号道路' },
    'Route 217': { reg: 'sinnoh', chapter: '冰河徽章', spot: '天冠山—雪峰市', road: '217号道路' },
    'Tour Maîtrise': { reg: 'kalos', chapter: '植物徽章', spot: '精练之塔' },
  };

  function parsePlaceKey(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const m = s.match(/^([a-z]+):(.+)$/i);
    if (m) return { reg: m[1].toLowerCase(), place: m[2].trim(), raw: s };
    return { reg: null, place: s, raw: s };
  }

  function lookupFind(parsed, fallbackReg) {
    if (!parsed) return null;
    const reg = parsed.reg || fallbackReg || null;
    if (reg) {
      const full = PLACE_FIND[`${reg}:${parsed.place}`];
      if (full) return { ...full, reg };
    }
    const bare = PLACE_FIND[parsed.place] || PLACE_FIND[parsed.raw];
    if (bare) return { ...bare, reg: bare.reg || reg || null };
    return reg ? { reg } : null;
  }

  function placeLabel(parsed, fallbackReg) {
    const hint = lookupFind(parsed, fallbackReg);
    const reg = parsed.reg || hint?.reg || fallbackReg || '';
    const ch = PCWR.place.resolveCh?.(reg, parsed.place);
    const gym = hint?.chapter || (ch != null ? PCWR.place.anchorOf(ch) : '');
    const spot = hint?.spot || hint?.area || '';
    const road = hint?.road
      ? hint.road
      : parsed.place
        ? PCWR.place.zhName(parsed.place, ch)
        : '';
    const extra = [];
    if (spot && spot !== gym) extra.push(spot);
    if (road && road !== spot && road !== gym) extra.push(road);
    return PCWR.place.formatWhere({
      ch,
      reg,
      gym,
      extra,
    });
  }

  /** 「关都 · 蓝色徽章 · 3号道路」— 地图 · 道馆 · 其余 */
  function formatPlaces(at, fallbackReg) {
    const parsed = placeList(at).map(parsePlaceKey).filter(Boolean);
    if (!parsed.length) return [];
    const out = [];
    for (const p of parsed) {
      const label = placeLabel(p, fallbackReg);
      if (label && !out.includes(label)) out.push(label);
    }
    return out;
  }

  function found(S, key, shiny) {
    const bag = S?.mega?.[shiny ? 's' : 'g']?.[key] || [];
    return bag.some((v) => count(v) > 0);
  }

  function bagCount(S, shiny) {
    const bag = S?.mega?.[shiny ? 's' : 'g'] || {};
    let n = 0;
    for (const key of Object.keys(bag)) {
      if (found(S, key, shiny)) n += 1;
    }
    return n;
  }

  function ownFlags(S, keys) {
    const list = [].concat(keys).filter(Boolean);
    return {
      haveNormal: list.length ? list.every((k) => found(S, k, false)) : false,
      haveShiny: list.length ? list.every((k) => found(S, k, true)) : false,
    };
  }

  function stonesUnlocked(S) {
    try {
      const N = PCWR.bridge.ns();
      if (typeof N.Mega?.open === 'function') return !!N.Mega.open();
      return !!N.Game.regionDone?.('kalos');
    } catch {
      return false;
    }
  }

  function grindSpotMatchesAt(spot, at) {
    const list = placeList(at);
    if (!list.length) return true;
    return list.some((raw) => {
      const p = parsePlaceKey(raw);
      const name = p?.place || String(raw);
      if (spot.routeKey !== name && spot.route !== name) return false;
      if (p?.reg && spot.reg && p.reg !== spot.reg) return false;
      return true;
    });
  }

  function pickBestGrind(rows) {
    const ranked = rows
      .filter((s) => Number.isFinite(s.score))
      .sort(
        (a, b) =>
          (a.lock ? 1 : 0) - (b.lock ? 1 : 0) ||
          a.score - b.score ||
          (a.remaining ?? 1e9) - (b.remaining ?? 1e9),
      );
    const best = ranked[0];
    if (!best) return null;
    const fewest = [...ranked]
      .filter((s) => !s.lock && s.remaining != null)
      .sort((a, b) => a.remaining - b.remaining)[0];
    const lv = best.poolLv ? Math.round(best.poolLv) : null;
    let why = best.lock
      ? '未解锁里按场次×路上均等级估算最快'
      : '按场次×路上均等级估算耗时最短（场次少≠每场打得快）';
    if (
      !best.lock &&
      fewest &&
      fewest !== best &&
      fewest.remaining != null &&
      best.remaining != null &&
      fewest.remaining < best.remaining
    ) {
      why = `场次比「${fewest.place || fewest.route}」多，但路上均Lv更低，综合更快`;
    } else if (lv) {
      why = `约 ${best.remaining ?? '?'} 场 × 路上均 Lv.${lv}，综合最快`;
    }
    return { ...best, why };
  }

  /** Wilds-until-N family KOs on story routes. need = gem next.remaining. */
  function grindSpotsForDrop(S, definition, next, complete) {
    if (complete || !next?.remaining || !definition.fam?.length) {
      return { rows: [], best: null };
    }
    const at = placeList(definition.at);
    try {
      const res = PCWR.predictCapture?.predictFamGrind?.(
        definition.fam,
        next.remaining,
        { state: S, limit: at.length ? 12 : 8, at: at.length ? at : null },
      );
      const rows = (res?.spots || [])
        .filter((s) => grindSpotMatchesAt(s, definition.at))
        .sort(
          (a, b) =>
            (a.lock ? 1 : 0) - (b.lock ? 1 : 0) ||
            (a.score ?? 1e18) - (b.score ?? 1e18),
        )
        .slice(0, at.length ? 6 : 4);
      const best = pickBestGrind(rows);
      if (best) {
        rows.forEach((s) => {
          s.best = s.ch === best.ch && s.routeKey === best.routeKey;
        });
      }
      return { rows, best };
    } catch {
      return { rows: [], best: null };
    }
  }

  function nextDrop(S, definition, domain, cursor, shinyDraw) {
    const keys = []
      .concat(definition.gem)
      .filter((key) => !(found(S, key, false) && found(S, key, true)));
    if (!keys.length) return null;
    const rate = definition.rate ?? 0.01;
    const rng = PCWR.predictRng;
    for (let index = cursor; index < cursor + LIMIT; index++) {
      if (rng.fixedRoll(S, domain, index, 0) >= rate) continue;
      const key =
        keys[
          Math.min(
            keys.length - 1,
            Math.floor(rng.fixedRoll(S, domain, index, 1) * keys.length),
          )
        ];
      const shiny = found(S, key, false)
        ? true
        : found(S, key, true)
          ? false
          : rng.fixedRoll(S, domain, index, shinyDraw) < 0.1;
      return {
        key,
        name: gemName(key),
        index,
        remaining: index - cursor + 1,
        shiny,
      };
    }
    return null;
  }

  function predictMegaStones(opts = {}) {
    const S = opts.state || PCWR.predictRng.saveState();
    const T = tables();
    if (!S) return { status: 'unknown', reason: '无存档' };
    const unlocked = stonesUnlocked(S);
    const live = liveFarmContext();
    const singles = (T.STONE_DROPS || []).map((definition) => {
      const key = definition.tag ?? definition.gem;
      const cursor = count(S.mega?.n?.[key]);
      const next = unlocked
        ? nextDrop(S, definition, `gem:${key}`, cursor, 2)
        : null;
      const gems = [].concat(definition.gem);
      const own = ownFlags(S, gems);
      const complete = own.haveNormal && own.haveShiny;
      const places = formatPlaces(definition.at, definition.reg);
      const farm = farmStatus({
        unlocked,
        complete,
        kind: 'single',
        when: definition.when,
        at: definition.at,
        key: String(key),
        reg: definition.reg,
        live,
      });
      const grind = grindSpotsForDrop(S, definition, next, complete);
      return {
        key: String(key),
        name: gems.map(gemName).join(' / '),
        kind: 'single',
        rate: definition.rate,
        cursor,
        next,
        places,
        hint: places.length ? '' : gemHint(gems),
        when: definition.when || null,
        whenLabel: whenLabel(definition.when),
        fam: definition.fam || [],
        famNames: famNames(definition.fam),
        rules: dropRules(definition, 'single'),
        farm,
        shinyOnly: false,
        grind: grind.rows,
        grindBest: grind.best,
        ...own,
        complete,
      };
    });
    const spots = (T.STONE_SPOTS || []).map((definition) => {
      const key = definition.gem;
      const cursor = count(S.mega?.q?.[key]);
      const savedWait =
        S.mega?.wait?.[key] ??
        (S.mega?.spot?.key === key ? Number(S.mega.spot.shiny) : undefined);
      const wait =
        savedWait === undefined ? null : { key, shiny: !!savedWait };
      const lastBattle = S.mega?.qb?.[key];
      const battles = count(S.stats?.battles);
      const battlesUntilCheck =
        Number.isFinite(Number(lastBattle)) && battles >= Number(lastBattle)
          ? Math.max(0, 15 - battles + Number(lastBattle))
          : 0;
      const next =
        unlocked && !wait
          ? nextDrop(S, { ...definition, rate: 0.01 }, `spot:${key}`, cursor, 1)
          : null;
      const own = ownFlags(S, key);
      const complete = own.haveNormal && own.haveShiny;
      const places = formatPlaces(definition.at, definition.reg);
      const farm = farmStatus({
        unlocked,
        complete,
        kind: 'spot',
        when: definition.when,
        at: definition.at,
        key,
        wait,
        reg: definition.reg,
        live,
      });
      return {
        key,
        name: gemName(key),
        kind: 'spot',
        rate: 0.01,
        cursor,
        next,
        wait,
        places,
        hint: places.length ? '' : gemHint(key),
        team: definition.team || [],
        battlesUntilCheck,
        when: definition.when || null,
        whenLabel: whenLabel(definition.when),
        rules: dropRules(definition, 'spot'),
        farm,
        shinyOnly: false,
        ...own,
        complete,
      };
    });
    const challenges = (T.STONE_CHALLENGES || []).map((definition) => {
      const cursor = count(S.mega?.r?.[definition.key]);
      const own = ownFlags(S, definition.key);
      const shinyOnly = !!definition.shiny;
      const complete = shinyOnly
        ? own.haveShiny
        : own.haveNormal && own.haveShiny;
      let next = null;
      const rng = PCWR.predictRng;
      if (unlocked && !complete) {
        for (let index = cursor; index < cursor + LIMIT; index++) {
          const shiny =
            shinyOnly ||
            rng.fixedRoll(S, `mraid:${definition.key}`, index, 0) < 0.1;
          if (
            rng.fixedRoll(S, `mraid:${definition.key}`, index, 1) <
              (definition.gem ?? 0.03) &&
            !found(S, definition.key, shiny)
          ) {
            next = {
              key: definition.key,
              name: gemName(definition.key),
              index,
              remaining: index - cursor + 1,
              shiny,
            };
            break;
          }
        }
      }
      const places = formatPlaces(definition.at, definition.reg);
      const farm = farmStatus({
        unlocked,
        complete,
        kind: 'challenge',
        when: definition.when,
        at: definition.at,
        key: definition.key,
        reg: definition.reg,
        live,
      });
      return {
        key: definition.key,
        name: gemName(definition.key),
        kind: 'challenge',
        rate: definition.gem ?? 0.03,
        cursor,
        next,
        places,
        hint: places.length ? '' : gemHint(definition.key),
        chapter: definition.chapter
          ? PCWR.bridge.t(definition.chapter) || definition.chapter
          : '',
        reg: definition.reg,
        when: definition.when || null,
        whenLabel: whenLabel(definition.when),
        rules: dropRules(definition, 'challenge'),
        farm,
        shinyOnly,
        ...own,
        complete,
      };
    });
    const ownedNormal = bagCount(S, false);
    const ownedShiny = bagCount(S, true);
    const hereBits = [
      live.hereLabel,
      live.indoor ? '室内' : '',
      live.phaseLabel,
    ].filter(Boolean);
    const hereNote = hereBits.length ? `当前：${hereBits.join(' · ')}。` : '';
    return {
      status: 'ready',
      unlocked,
      live: {
        phaseLabel: live.phaseLabel,
        indoor: live.indoor,
        hereLabel: live.hereLabel,
      },
      singles,
      spots,
      challenges,
      ownedNormal,
      ownedShiny,
      note: unlocked
        ? `存档里普通石 ${ownedNormal}、异色石 ${ownedShiny}。${hereNote}野外石：指定地点+时段打赢目标精灵才计次（抓不抓都算）；超级团体战随天气开放。`
        : '通关卡洛斯联盟后，才会开始超级石的掉落计数。',
    };
  }

  PCWR.predictMega = {
    predictMegaStones,
    found,
    gemName,
    stonesUnlocked,
    liveFarmContext,
  };
})();
