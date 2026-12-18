// Browser + Node. The catalogue describes possible encounters, not a player's unlocks.
const PARIS = 'Europe/Paris';
const HOUR = 3600000;
const DAY = 24 * HOUR;
const TIERS = ['', 'I', 'II', 'III', 'IV', 'V', '异色', '捕捉'];
const REGIONS = { kanto: '关都', johto: '城都', hoenn: '丰缘', sinnoh: '神奥', unova: '合众', kalos: '卡洛斯' };
const MEGAS = { 71501: '超级超梦 X', 71502: '超级超梦 Y', 73801: '超级拉帝亚斯',
  73811: '超级拉帝欧斯', 73821: '原始盖欧卡', 73831: '原始固拉多', 73841: '超级烈空坐', 77191: '超级蒂安希' };
/** Game CONFIG keeps French theme labels; offline/UI catalog uses these keys. */
const UNDER_THEME_ZH = {
  flooded: '水淹',
  volcanic: '火山',
  crystal: '水晶',
  dark: '幽暗',
  ancient: '远古',
  galleries: '坑道',
};
const TYPE_ZH = {
  normal: '一般', fire: '火', water: '水', grass: '草', electric: '电', ice: '冰',
  fighting: '格斗', poison: '毒', ground: '地面', flying: '飞行', psychic: '超能',
  bug: '虫', rock: '岩石', ghost: '幽灵', dragon: '龙', dark: '恶', steel: '钢', fairy: '妖精',
};
const date = new Intl.DateTimeFormat('sv-SE', { timeZone: PARIS, dateStyle: 'short' });

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function timestamp(value, field) {
  const ms = typeof value === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)
    ? Date.parse(value) : value;
  check(Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime()), `${field} 需为毫秒或带时区的 ISO 时间`);
  return ms;
}

function t(N, text) {
  if (text == null || text === '') return text;
  return N._t?.(String(text)) ?? String(text);
}

function mon(N, id) {
  // Prefer client DEX (zh-Hans via i18n pack); MEGAS is a last-resort Chinese fallback.
  const name = N.Game.DEX?.[id]?.name || MEGAS[id] || t(N, N.Game.DEX?.[id]?.name) || '首领';
  return `${name} #${id}`;
}

function leagues(N) {
  const T = N.STORY;
  return (T.REGIONS || []).filter(r => r.key).map(({ key }) => ({
    reg: key,
    chapters: T.chaptersOf(key).filter(c => T.CHAPTERS[c]?.league),
  })).filter(r => r.chapters.length);
}

function regular(N, add) {
  const { LegendZones: L, STORY: T, CONFIG: C } = N;
  for (const z of [...L.ZONES, ...(L.ROAM_ZONES || [])]) {
    if (z.wb || z.mega) continue;
    const id = z.id, reg = z.region, team = `zone:${id}`;
    const subtitle = `${REGIONS[reg] || reg} · ${t(N, z.zone) || id}`;
    if (!z.roam) {
      for (const foe of z.forms || [z.boss ?? id]) {
        const key = z.forms && foe !== id ? `${team}:${foe}` : team;
        add({ key, kind: 'zone', id, reg, team, foe, title: mon(N, foe), subtitle });
      }
    }
    const stages = z.noElite ? [] : [...C.ELITE.TIERS];
    if (L.chromaOn?.()) {
      if (z.chromaOf) stages.push('c2');
      else if (!z.noElite) stages.push('c1', 'c2');
    }
    for (const step of stages) {
      const chroma = step === 'c1' ? 1 : step === 'c2' ? 2 : 0;
      const tier = chroma ? 6 : step;
      add({ key: `elite:${id}:${step}`, kind: 'elite', id, reg, team, foe: id, tier, chroma,
        title: `${mon(N, id)} · 精英 ${TIERS[tier]}${chroma === 2 ? '捕捉' : ''}`, subtitle });
    }
  }
  for (const { reg, chapters } of leagues(N)) {
    const region = REGIONS[reg] || reg;
    for (const ch of chapters) {
      const gym = T.CHAPTERS[ch].steps.find(s => s.kind === 'gym');
      if (!gym) continue;
      add({ key: `gym:${ch}`, kind: 'gym', ch, reg, from: T.leagueOf(ch)[0], team: null,
        title: `${region} · ${t(N, gym.leader || gym.name)}`, subtitle: `剧情联盟 · 第 ${ch} 章` });
    }
    for (const tier of C.ELITE.TIERS) {
      add({ key: `league:${reg}:${tier}`, kind: 'league', reg, tier, team: `league:${reg}`,
        title: `${region} · 精英联盟 ${TIERS[tier]}`, subtitle: `${chapters.length} 场连战` });
    }
  }
}

function sampleRaid(C, pool) {
  const offers = Array.from({ length: C.BOTS }, (_, i) => ({
    key: `bot${i}`, name: `假想助战 ${i + 1}`,
    mons: Array.from({ length: C.MINE }, (_, j) => ({
      id: pool[(i * C.MINE + j + 1) % pool.length], level: C.BOT_LEVEL[0], rank: C.BOT_RANK?.[0] ?? 0, shiny: false,
    })),
  }));
  return { boss: pool[0], offers, pick: offers.slice(0, C.ALLIES).map(o => o.key) };
}

function events(N, add, now) {
  const { CONFIG: C, MegaRaid: M, MegaChapters: MC, Raids: R, WorldBoss: W } = N;
  const template = (fields, when = now) => ({ source: 'manual', timezone: PARIS, when, ...fields });
  // Ask the client for Paris midnights, including the 23/25-hour days.
  const windowOf = when => {
    if (!R?.nextDay) return {};
    const validUntil = R.nextDay(when);
    return { validFrom: R.nextDay(validUntil - 36 * HOUR), validUntil };
  };
  const tuesday = Date.parse(`${date.format(now)}T12:00:00Z`);
  const tue = tuesday + ((2 - new Date(tuesday).getUTCDay() + 7) % 7) * DAY;
  const weeklyWindow = windowOf(tue), dailyWindow = windowOf(now);
  for (const id of M?.BOSSES || []) {
    const zone = N.LegendZones.get(id);
    if (!zone?.mega) continue;
    for (const step of [7, ...C.ELITE.TIERS, 6]) {
      add({ key: `legmega:${id}:${step}`, kind: 'legmega', id, reg: zone.region, foe: id,
        team: `zone:${id}`, step, tier: step === 7 ? 1 : step, chroma: step === 6 ? 2 : 0,
        mcap: step >= 6, title: `${mon(N, id)} · ${TIERS[step]}`, subtitle: '周二传说超级团体战',
        template: template({ ...weeklyWindow, boss: id, step }, tue) });
    }
  }
  for (const r of MC?.RAIDS || []) {
    const ch = MC.chapterOf(r.key);
    if (!Number.isInteger(ch) || ch < 0) continue;
    const slot = C.WEATHER.SLOT_MS;
    const from = Math.floor(now / slot) * slot;
    add({ key: `mega:${r.key}`, kind: 'mega', id: MC.zoneId(r.key), mch: r.key, reg: r.reg,
      ch, team: null, foe: r.mega, when: r.when ?? null, title: mon(N, r.mega),
      subtitle: `${REGIONS[r.reg] || r.reg} · ${t(N, r.chapter)}${
        r.when || r.trainer ? ` · ${t(N, N.CONFIG?.WEATHER?.TYPES?.[r.when]?.name || r.when || r.trainer)}` : ''}`,
      template: template({ chapter: ch, weather: r.when ?? null, validFrom: from, validUntil: from + slot }) });
  }
  const day = date.format(now);
  if (R?.poolOn) {
    for (const { reg } of leagues(N)) {
      const pool = R.poolOn(reg, day);
      if (!pool?.length) continue;
      add({ key: `raid:${reg}`, kind: 'raid', team: R.teamKey(reg), reg, size: C.RAID.MINE,
        title: `${REGIONS[reg] || reg} · 今日闪光团体战`,
        template: template({ ...dailyWindow, day, ...sampleRaid(C.RAID, pool) }) });
    }
  }
  if (W && C.WORLDBOSS) {
    const cfg = C.WORLDBOSS, id = cfg.ID || 493;
    const first = W.fridayFrom(now);
    for (const phase of ['shield', 'capture']) {
      const shield = phase === 'shield';
      const extra = shield
        ? { day: 0, left: cfg.PER_DAY, used: [], boost: 1, validFrom: first, validUntil: W.at18(first, 1) }
        : { fallAt: first + DAY, validFrom: first + DAY, validUntil: first + DAY + cfg.CAPTURE_H * HOUR };
      add({ key: `wb:${phase}`, kind: 'wb', id, reg: cfg.UNLOCK, foe: id, phase, size: cfg.TEAM,
        team: shield ? 'wb' : `zone:${id}`, title: `世界首领 · ${shield ? '护盾' : '捕获'}`,
        template: template({ phase, first, n: 1, ...extra }, first + (shield ? 1 : 25) * HOUR) });
    }
  }
  if (N.CandyRun && C.CANDY_RUN) {
    // Offline has no Cloud day type — never invent water/fire; UI/CLI must pick.
    add({
      key: 'candy',
      kind: 'candy',
      team: 'candy',
      title: '糖果工厂',
      subtitle: '请选择今日敌方属性后再计算（离线无法自动同步）',
      size: C.CANDY_RUN.TEAM,
      needType: true,
      type: null,
      template: template({ ...dailyWindow, day, start: 1, best: 0 }),
    });
  }
  if (C.UNDERGROUND?.THEMES?.length) {
    const themes = C.UNDERGROUND.THEMES;
    const size = C.UNDERGROUND.TEAM || 3;
    for (const th of themes) {
      const zh = UNDER_THEME_ZH[th.key] || th.key;
      const typesZh = (th.types || []).map((ty) => TYPE_ZH[ty] || ty).join(' / ');
      add({
        key: `underground:${th.key}:150`,
        kind: 'underground',
        team: 'underground',
        title: `地下通道 · ${zh}`,
        subtitle: typesZh ? `属性 ${typesZh} · 出发 150` : '出发 150',
        size,
        theme: th.key,
        template: template({
          theme: th.key,
          start: 150,
          best: 179,
          types: th.types || [],
        }),
      });
    }
  }
}

function rows(N, version = null) {
  const list = [];
  const add = row => {
    if (row.template) row.template = { key: row.key, version, ...row.template };
    list.push({ size: N.CONFIG.TEAM_SIZE || 6, ...row });
  };
  regular(N, add);
  events(N, add, N.Game.time?.() ?? Date.now());
  return list;
}

export function catalog(N, version = null) {
  const list = rows(N, version);
  // Trainer-only MegaChapters have no selectable weather. Ask the client for
  // an actual slot for the example; never shift a supplied snapshot to fit.
  const trainers = list.filter(f => f.kind === 'mega' && !f.when);
  if (trainers.length) {
    const G = N.Game, state = G.freshState(), slot = N.CONFIG.WEATHER.SLOT_MS;
    state.adv = { chapter: 0, unlocked: 0, badges: [], nodes: [] };
    G.sandbox(state, () => {
      try {
        for (const f of trainers) {
          assumeRegion(N, state, f, []);
          const t = f.template;
          for (let offset = 0; offset < 7 * DAY; offset += slot) {
            G.setClock(t.when + offset);
            const here = N.MegaChapters.here(f.ch);
            if (here?.key !== f.mch) continue;
            t.when += offset;
            t.validFrom = here.until - slot;
            t.validUntil = here.until;
            break;
          }
        }
      } finally { G.setClock(null); }
    });
  }
  return list;
}

function inputs(N, key, snapshot, when, version) {
  const row = rows(N).find(r => r.key === key);
  check(row, `该客户端无此场次：${key}`);
  const { template, ...fight } = row;
  const s = snapshot ?? {};
  check(typeof s === 'object' && !Array.isArray(s), '快照必须是 JSON 对象');
  const source = s.source ?? 'manual';
  check(source === 'manual' || source === 'snapshot', 'source 须为 manual 或 snapshot');
  const real = source === 'snapshot';
  if (real) {
    check(s.key === key, '真实活动快照须绑定同一场次 key');
    check(s.when != null && s.validFrom != null && s.validUntil != null, '真实活动快照须提供时间与有效期');
    check(s.version?.sha256 && Object.hasOwn(s.version, 'build'), '真实活动快照须绑定 version.sha256 与 build');
  }
  if (s.key != null) check(s.key === key, '场次 key 不匹配');
  if (s.version != null) {
    check(s.version.sha256 && s.version.sha256 === version?.sha256, '快照客户端 SHA256 摘要不匹配');
    for (const k of ['file', 'build']) {
      if (Object.hasOwn(s.version, k)) check(s.version[k] === version[k], `快照客户端 ${k} 不匹配`);
    }
  }
  if (real || s.timezone != null) check(s.timezone === PARIS, `客户端活动时区须为 ${PARIS}`);
  const at = timestamp(when ?? s.when ?? Date.now(), 'when');
  if (s.when != null) check(timestamp(s.when, '快照 when') === at, '快照时间与指定模拟时间冲突');
  if (s.validFrom != null || s.validUntil != null || fight.kind === 'mega') {
    const from = timestamp(s.validFrom, '有效期 validFrom'), until = timestamp(s.validUntil, '有效期 validUntil');
    check(from <= at && at < until, '模拟时间不在活动有效期内（已过期或尚未开始）');
  }
  if (fight.kind === 'legmega') {
    check(s.boss === fight.id && s.step === fight.step, '周二快照须包含匹配的首领 boss 与阶段 step');
    check(new Date(`${date.format(at)}T12:00:00Z`).getUTCDay() === 2, '传说超级团体战须在巴黎时间周二');
  } else if (fight.kind === 'mega') {
    check(s.weather === fight.when && s.chapter === fight.ch, '天气或章节与所选超级团体战不符');
  } else if (fight.kind === 'raid' || fight.kind === 'candy') {
    check(s.day === date.format(at), '活动日期 day 与巴黎时间不符');
    if (fight.kind === 'candy') check(N.CandyRun.TYPES.includes(s.type), '缺少或无效的糖果日属性 type');
    else check(N.Raids.poolOn(fight.reg, s.day).includes(s.boss), '当日团体战首领不在地区候选中');
  } else if (fight.kind === 'wb') {
    check(s.phase === fight.phase && Number.isSafeInteger(s.n) && s.n > 0, '世界首领场次 n 或阶段不符');
    timestamp(s.first, '世界首领首期起点 first');
    if (s.phase === 'capture') timestamp(s.fallAt, '破盾时间 fallAt');
  }
  return { fight, s, at, real, event: !!template };
}

// Only local data providers, never a replacement for a combat or eligibility function.
// DayFile loaders are asynchronous and cache a day in the client closure: use a fresh
// engine page for each task. No sandbox is kept open across an await.
export async function loadScenario(N, state, key, snapshot, when, version) {
  const { fight: f, s, at, event } = inputs(N, key, snapshot, when, version);
  const undo = [];
  const cleanup = () => { while (undo.length) undo.pop()(); };
  if (!event) return cleanup;
  check(state !== N.Game.S, '场次只接受独立存档');
  const provide = (obj, name, fn) => {
    const previous = obj?.[name];
    check(typeof previous === 'function', `客户端缺少本地数据源 ${name}`);
    obj[name] = fn;
    check(obj[name] === fn, `客户端不接受本地数据源 ${name}，请使用独立本地开发页`);
    undo.push(() => { obj[name] = previous; });
  };
  try {
    // WorldBoss has its own source clock. Weather and normal battles use Game.setClock.
    if (['legmega', 'raid', 'candy'].includes(f.kind) && N.Game.time) {
      provide(N.Clock, 'now', () => at);
    }
    if (f.kind === 'legmega') {
      const M = N.MegaRaid;
      check(M.isLocal?.(), '周首领仅可在独立本地客户端指定');
      const previous = M.forced();
      M.force(f.id);
      undo.push(() => M.force(previous));
      // Game MegaRaid.ready gates on owning the base form (or STORY.KALOS_PREVIEW).
      // Offline BOX sims are hypothetical combat — skip that unlock gate.
      if (!N.STORY.KALOS_PREVIEW) {
        const preview = N.STORY.KALOS_PREVIEW;
        N.STORY.KALOS_PREVIEW = true;
        undo.push(() => {
          N.STORY.KALOS_PREVIEW = preview;
        });
      }
    } else if (f.kind === 'mega' && f.when) {
      const previous = N.WEATHER.forced;
      N.WEATHER.force(f.when);
      undo.push(() => N.WEATHER.force(previous));
    } else if (f.kind === 'wb' && s.phase === 'capture') {
      const first = timestamp(s.first, 'first'), fallAt = timestamp(s.fallAt, 'fallAt');
      const ed = { n: s.n, fallAt };
      check(N.WorldBoss.useSource?.({ get: () => ({ first, ed }), now: () => at }),
        '客户端未接受世界首领捕获数据源，需独立本地开发页');
      undo.push(() => N.WorldBoss.useSource(null));
    } else if (f.kind === 'raid' || f.kind === 'candy') {
      check(N.DayFile?.on?.(), '该客户端缺少离线 DayFile 日程入口');
      const raid = f.kind === 'raid';
      const data = raid ? {
        today: s.day, from: s.day, days: { [s.day]: { [f.reg]: s.boss } },
        draw: f.reg, drawFrom: s.day, drawN: 1,
      } : { day: s.day, type: s.type };
      provide(N.DayFile, raid ? 'raidDays' : 'candyDay', async () => ({ data, error: null }));
      await N.Game.sandbox(state, () => raid ? N.Raids.sync() : N.CandyRun.loadDay());
    }
    return cleanup;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function assumeRegion(N, state, f, warnings) {
  const adv = state.adv;
  const badge = name => {
    check(name, '客户端缺少所需徽章配置');
    if (!adv.badges.includes(name)) {
      adv.badges.push(name);
      warnings.push(`仅本场假设已有徽章：${name}`);
    }
  };
  const reg = ['legmega', 'mega'].includes(f.kind) ? 'kalos'
    : ['wb', 'league', 'raid'].includes(f.kind) ? f.reg : null;
  if (reg && !N.Game.regionDone(reg)) {
    const last = leagues(N).find(l => l.reg === reg)?.chapters.at(-1);
    badge(N.STORY.CHAPTERS[last]?.steps.find(s => s.kind === 'gym')?.badge);
    check(N.Game.regionDone(reg), `客户端未确认 ${reg} 联盟通关`);
  }
  if (f.kind === 'elite' || f.kind === 'league') badge(N.CONFIG.UNDERGROUND.OPEN_BADGE);
  if (f.kind === 'raid') badge(N.CONFIG.RAID.UNLOCK);
  if (f.kind === 'candy') badge(N.CONFIG.CANDY_RUN.UNLOCK);
  if (f.reg) {
    const chapter = f.from ?? f.ch ?? N.STORY.firstChapterOf(f.reg);
    check(Number.isInteger(chapter) && chapter >= 0, `客户端缺少 ${f.reg} 章节`);
    adv.chapter = chapter;
    if (f.kind === 'mega' || f.kind === 'gym') adv.unlocked = Math.max(adv.unlocked, f.ch);
    warnings.push(`按手选${REGIONS[f.reg] || f.reg}场次模拟，未核实剧情解锁进度`);
  }
}

function tuesday(N, state, f, real, warnings) {
  const M = N.MegaRaid, L = N.LegendZones;
  check(M.week()?.boss === f.id && M.today() && M.unlocked(), '客户端未接受周二首领、日期或卡洛斯资格');
  const base = L.get(f.id)?.base;
  if (base != null && N.Game.owns && !N.Game.owns(base)) {
    warnings.push(
      `未持有基础形态 ${mon(N, base)}；本场按可开战假想推演，真页仍可能要求持有`,
    );
  }
  check(M.ready(f.id), '客户端拒绝周二活动开门（预览门禁未生效）');
  const rec = state.elite?.[f.id];
  const t = f.step === 7 ? 0 : f.step - 1;
  const prior = rec?.r?.t ?? rec?.t;
  if (prior != null && prior !== t) {
    check(!real, '周二快照阶段与导入的精英进度冲突');
    warnings.push(`手选周二阶段覆盖 BOX 精英进度 ${prior}，仅本场按 ${t} 档已过`);
  }
  (state.elite ??= {})[f.id] = { r: { t, ats: {} }, ...(f.step !== 7 ? { mc: { caught: 1 } } : {}) };
  check(M.nextStep(f.id) === f.step && M.open(f.id) && (f.step !== 6 || L.chromaStage(f.id) === 2),
    '客户端拒绝周二阶段，请核对首领、捕捉与精英进度');
  if (f.mcap) warnings.push('只估计击倒胜率，不含捕获球概率');
}

function raid(N, state, f, s) {
  const R = N.Raids, C = N.CONFIG.RAID, G = N.Game;
  check(Array.isArray(s.offers) && s.offers.length >= C.BOTS, `需提供至少 ${C.BOTS} 组完整助战名单`);
  const keys = new Set(), uids = new Set(state.mons.map(m => m.uid));
  const offers = s.offers.map((o, i) => {
    check(typeof o?.key === 'string' && o.key && !keys.has(o.key), '助战 key 缺失或重复');
    check(!o.friend, '仅支持客户端本地助战名单，不能将好友当作本地助战');
    keys.add(o.key);
    check(Array.isArray(o.mons) && o.mons.length === C.MINE, `助战 ${i + 1} 人数不足或超限`);
    const name = o.name || o.key;
    const mons = o.mons.map((m, j) => {
      const uid = m?.uid ?? `${o.key}-${j}`;
      check(typeof uid === 'string' && uid && !uids.has(uid), '助战个体 uid 冲突');
      uids.add(uid);
      check(Number.isInteger(m?.id) && G.DEX[m.id] && Number.isInteger(m.level) && m.level >= C.BOT_LEVEL[0] &&
        m.level <= C.BOT_LEVEL[1] && Number.isInteger(m.rank) && m.rank >= (C.BOT_RANK?.[0] ?? 0) &&
        m.rank <= (C.BOT_RANK?.[1] ?? 0) && typeof m.shiny === 'boolean', '助战编号、等级、等阶或异色无效');
      return { uid, id: m.id, level: m.level, rank: m.rank, shiny: m.shiny, xp: 0, owner: name,
        bot: true, statMult: C.BOT_STATS ?? 1 };
    });
    return { key: o.key, name, mons };
  });
  check(Array.isArray(s.pick) && s.pick.length === C.ALLIES && new Set(s.pick).size === C.ALLIES &&
    s.pick.every(k => keys.has(k)), `须选择 ${C.ALLIES} 组不同且存在的助战`);
  const mine = state.team || [];
  if (mine.length) {
    check(mine.length === C.MINE && new Set(mine).size === C.MINE &&
      mine.every((uid, i) => G.getMon(uid) && !G.holdsOne(mine.slice(0, i), G.getMon(uid))), '己方团战队伍人数或个体不合法');
  }
  check(R.ready() && R.bossOn(f.reg) === s.boss && !R.done(f.reg), '团战日程未载入、首领冲突或已完成');
  const r = R.state;
  r.botsV = 3;
  (r.bots ??= {})[f.reg] = offers;
  (r.botsBoss ??= {})[f.reg] = s.boss;
  (r.pick ??= {})[f.reg] = [...s.pick];
  const actual = R.offers(f.reg);
  check(actual.length === offers.length && actual.every(o => keys.has(o.key)), '客户端未接受所给助战名单');
  const form = R.formOf(s.boss, f.reg, s.day);
  check(s.form == null || s.form === form, '当日首领形态冲突');
  Object.assign(f, { key: `raid:${f.reg}:${s.day}`, boss: s.boss, form, foe: form, date: s.day,
    ready: true, drawn: true, done: false, offers: actual });
}

function world(N, state, f, s, at, warnings) {
  const W = N.WorldBoss, C = N.CONFIG.WORLDBOSS;
  const first = timestamp(s.first, 'first');
  check(W.editionAt(first, at) === s.n, '世界首领日期不在指定期内');
  const start = W.startOf(first, s.n), end = W.at18(start, C.SHIELD_DAYS);
  if (s.phase === 'capture') {
    const fallAt = timestamp(s.fallAt, 'fallAt');
    check(start <= fallAt && fallAt < end && fallAt <= at && at < fallAt + C.CAPTURE_H * HOUR,
      '世界首领破盾时间或捕获窗口无效');
    const st = W.state(at);
    check(st.phase === 'capture' && st.n === s.n && st.fallAt === fallAt && W.catchable(st),
      '客户端未接受世界首领捕获阶段');
    Object.assign(f, { key: `wb:${s.n}:capture`, st, left: 0, used: [] });
    warnings.push('只估计击倒胜率，不含捕获球概率');
    return;
  }
  check(Number.isInteger(s.day) && s.day >= 0 && s.day < C.SHIELD_DAYS &&
    W.at18(start, s.day) <= at && at < W.at18(start, s.day + 1), '世界首领护盾天数与时间不符');
  check(Number.isInteger(s.left) && s.left > 0 && s.left <= C.PER_DAY, '护盾剩余次数耗尽或无效');
  check([1, ...C.BOOST.map(b => b[1])].includes(s.boost), '护盾增益无效');
  const spent = C.PER_DAY - s.left;
  const owned = new Set([...state.mons, ...(state.pension?.mons || []).map(x => x.mon)].map(m => m.uid));
  check(Array.isArray(s.used) && s.used.length >= spent && s.used.length <= spent * C.TEAM &&
    new Set(s.used).size === s.used.length && s.used.every(uid => owned.has(uid)), '护盾已用个体与次数或 BOX 不符');
  check(!(state.team || []).some(u => s.used.includes(u)), '手选队包含护盾已用个体');
  const pick = `${s.n}:${s.day}`;
  state.wb = { ...state.wb, ed: s.n, day: s.day, n: spent, pick, used: Object.fromEntries(s.used.map(u => [u, true])) };
  const st = { phase: s.phase, n: s.n, day: s.day, boost: s.boost };
  Object.assign(f, { key: `wb:${pick}`, st, left: s.left, used: [...s.used] });
}

export function prepareScenario(N, state, key, snapshot, when, version) {
  check(state && state !== N.Game.S && Array.isArray(state.mons) && Array.isArray(state.adv?.nodes),
    '场次需独立合成存档且 adv.nodes 必须为数组');
  const { fight: f, s, at, real, event } = inputs(N, key, snapshot, when, version);
  const warnings = [real ? '按用户提供的快照复现，未联网核实' : '手选假想场景，不代表实际开放或真实活动'];
  f.source = real ? 'snapshot' : 'manual';
  f.timezone = PARIS;
  let time = at;
  const G = N.Game;
  G.sandbox(state, () => {
    try {
      G.setClock(time);
      assumeRegion(N, state, f, warnings);
      if (f.kind === 'gym') {
        f.gym = N.STORY.CHAPTERS[f.ch].steps.find(g => g.kind === 'gym');
        f.boss = null;
      } else if (f.kind === 'elite' || f.kind === 'zone') {
        const L = N.LegendZones;
        if (!real) {
          for (let h = 1; h <= 32 * 24 && L.shut(f.id); h++) G.setClock(time = at + h * HOUR);
        }
        check(!L.shut(f.id), '传说场次当前时间未开放');
        if (time !== at) warnings.push('已顺延至客户端允许的传说开放时间');
        if (f.kind === 'elite') f.foe = L.eliteFoe(L.get(f.id));
        check(s.foe == null || s.foe === f.foe, '传说首领形态冲突');
      } else if (f.kind === 'legmega') {
        tuesday(N, state, f, real, warnings);
      } else if (f.kind === 'mega') {
        const MC = N.MegaChapters;
        const here = MC.here(f.ch);
        check(MC.open() && MC.active(f.mch) && here?.key === f.mch && here.id === f.foe &&
          (here.when ?? null) === f.when && here.until === timestamp(s.validUntil, 'validUntil') &&
          timestamp(s.validFrom, 'validFrom') === here.until - N.CONFIG.WEATHER.SLOT_MS,
        '客户端未接受该天气窗，请核对天气、章节和起止时间');
        f.until = here.until;
        f.key = `mega:${f.mch}:${here.until}`;
        f.shiny = !!MC.foe(f.mch).shiny;
      } else if (f.kind === 'raid') {
        raid(N, state, f, s);
      } else if (f.kind === 'wb') {
        world(N, state, f, s, time, warnings);
      } else if (f.kind === 'candy') {
        const CR = N.CandyRun;
        const today = CR.today();
        check(today?.day === s.day && today.type === s.type, '客户端未载入对应糖果日期与属性');
        check(Number.isSafeInteger(s.best) && s.best >= 0, '糖果历史最佳层数 best 无效');
        // best() creates the client's versioned candy record, including reward totals.
        CR.best();
        state.candy = { ...state.candy, best: s.best };
        check(CR.unlocked() && CR.starts().includes(s.start), '糖果工厂起始层未开放');
        Object.assign(f, { key: `candy:${s.day}:${s.type}:${s.start}`, day: s.day, type: s.type,
          best: s.best, start: s.start, done: false, off: false });
      }
      if (event) f.scenarioKey = key;
    } finally {
      G.setClock(null);
    }
  });
  return { fight: f, warnings, when: time };
}
