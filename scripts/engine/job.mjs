import { makeState } from './state.mjs';
import { withSnapshot } from './adapter.mjs';
import { loadScenario, prepareScenario } from './scenarios.mjs';

function validateTeam(f, team, names, out) {
  const T = PCWR.team;
  if (team.length > T.teamSize(f) || (f.kind === 'raid' && team.length && team.length !== T.teamSize(f)))
    throw new Error(`请核对己方队伍人数，本场队伍规格 ${T.teamSize(f)} 只`);
  if (new Set(team).size !== team.length) throw new Error('同一个体不能重复上场');
  for (const uid of team) {
    if (!names.has(uid)) throw new Error(`BOX 不存在个体 ${uid}`);
    if (out.has(uid)) throw new Error(`${uid} 正在外出，请先从手选队移除`);
    if (f.used?.includes(uid)) throw new Error(`${uid} 已在本期护盾战使用`);
  }
  if (team.length && (!T.fits(f, team) || T.teamNow(f).join() !== team.join()))
    throw new Error('队伍资格冲突：请核对地区、同种、传说和超级形态限制');
}

function ensureResult(raw) {
  if (!raw || raw.none || raw.empty || raw.shut || raw.off || raw.skip)
    throw new Error(raw?.reason || (raw?.shut ? '该时间场次未开放' : '无合法队伍或活动条件不完整'));
  return raw;
}

async function fixed(f, state, team, when, from, count, progress, check) {
  const { sim, chance } = PCWR;
  const player = sim.makePlayer(f, { runs: 0 }, state, when);
  const trials = [];
  for (let i = 0; i < count; i += 6) {
    const seeds = chance.seq(from + i, Math.min(6, count - i));
    const batch = await player.play.at(team, seeds);
    check();
    for (const [j, r] of batch.entries()) {
      if (r.err || r.empty || r.off || !(r.steps > 1))
        throw new Error(`种子 ${seeds[j]}：${r.error || '未正常结算'}`);
      trials.push({ seed: seeds[j], win: r.win, steps: r.steps, prog: r.prog });
    }
    progress({ label: from === 1000 ? '手选队' : '额外复核', runs: trials.length, total: count });
  }
  const wins = chance.countWins(trials);
  return { uids: team, wins, n: count, pct: chance.pct(wins, count), trials,
    prog: chance.avgProg(trials), steps: chance.avgWonSteps(trials) };
}

function presenter(names, out, level) {
  return (row, byUid = {}) => {
    if (!row) return;
    if (row.errN || row.off || row.empty) throw new Error(row.error || '试跑未正常结算');
    const team = row.uids.map(uid => {
      const m = names.get(uid) || byUid[uid];
      return { uid, code: m.code || `#${m.id}`, name: m.name, rank: m.rank, shiny: m.shiny,
        actualLevel: names.get(uid)?.level, up: m.up, down: m.down, strength: m.strength,
        level: level === 'max' ? 100 : m.level, away: out.has(uid), need: !!byUid[uid]?.need };
    });
    if (row.depth) return { team, n: row.n, depth: row.meanFloor, median: row.p50, reach: row.reach };
    if (row.dmg != null) return { team, damage: row.dmg, lo: row.lo, hi: row.hi, secs: row.secs };
    const { wins, n, pct, prog, steps, turns, allies, trials } = row;
    return { team, wins, n, pct, prog, steps: Number.isFinite(steps) ? steps : null, turns, allies, trials };
  };
}

export async function runJob(N, doc, task, version, progress) {
  const context = makeState(N, doc, task);
  const cleanup = await loadScenario(N, context.state, task.fight, task.snapshot, task.when, version);
  try {
    return await evaluate(N, task, version, progress, context);
  } finally {
    cleanup();
  }
}

async function evaluate(N, task, version, progress, { state, names, out, warnings: inputWarnings }) {
  const { team, level, mode, snapshot, extra } = task;
  const { fight: f, when, warnings } = prepareScenario(N, state, task.fight, snapshot, task.when, version);
  state.team = [...team];
  state.eventTeams = { ...state.eventTeams, ...(f.team && { [f.team]: [...team] }) };
  if (PCWR.sim.isWbShield(f)) {
    state.eventTeams.wb = [...team];
    state.wb = { ...state.wb, pick: `${f.st.n}:${f.st.day}` };
    if (level === 'max') {
      for (const mon of [...state.mons, ...state.pension.mons.map(x => x.mon)]) mon.level = N.CONFIG.MAX_LEVEL;
    }
  }
  const present = presenter(names, out, level);
  const result = { version, fight: task.fight, key: f.key, title: f.title, mode, level,
    when: new Date(when).toISOString(), snapshot, edits: task.edits,
    warnings: [...inputWarnings, ...warnings, '离线已跑通，精度未对照；胜率为击倒率，不代表捕获率。'] };
  const special = f.kind === 'raid' || f.kind === 'candy' || PCWR.sim.isWbShield(f);
  if (extra && special) throw new Error('本活动使用专属统计，暂不支持额外复核');
  if (extra && !team.length && mode === 'target') throw new Error('目标模式额外复核需要手选队');
  if (mode === 'target' && (f.kind === 'candy' || PCWR.sim.isWbShield(f))) throw new Error('本场无胜率目标档');
  if (mode === 'recommend' && (f.kind === 'candy' || PCWR.sim.isWbShield(f))) {
    throw new Error('本场不跑推荐阵容');
  }
  if (f.kind !== 'candy' && !PCWR.sim.isWbShield(f)) result.seeds = [1000, 1059];
  return withSnapshot(N, state, names, level, when, async (ns, check) => {
    // findFight groups only the currently visible entries. A manual scenario
    // may legitimately be absent (already cleared, or a different tier).
    const visible = ns.Game.sandbox(structuredClone(state), () => PCWR.fights.findFight(f.key));
    if (visible && (visible.kind !== f.kind || (visible.team ?? null) !== (f.team ?? null)))
      throw new Error('场次与客户端分组或队伍键冲突');
    validateTeam(f, team, names, out);
    const opts = { onProgress: p => { check(); progress(p); } };
    const start = special ? when : PCWR.sim.whenOpen(f) ?? when;
    if (!Number.isFinite(start)) throw new Error('未找到可开战时间');
    if (start !== when) {
      result.when = new Date(start).toISOString();
      result.warnings.push(`按下次开放时间模拟：${result.when}`);
    }
    if (team.length) {
      const manual = special
        ? ensureResult(await PCWR.sim.chanceOnly(f, opts)).now
        : await fixed(f, state, team, start, 1000, PCWR.sim.FINAL_RUNS, progress, check);
      if (manual?.uids.join() !== team.join()) throw new Error('引擎未接受完整手选队，已停止统计');
      result.now = present(manual);
    }
    if (mode === 'search') {
      const raw = ensureResult(await PCWR.sim.search(f, opts));
      result.available = present(raw.available || raw.best);
      result.owned = present(raw.owned);
      if (!result.available && !result.owned) throw new Error('未找到可出战的合法阵容');
      if (raw.later) {
        result.later = raw.later.map(row => present(row));
        result.total = raw.total;
      }
    } else if (mode === 'target') {
      const raw = ensureResult(await PCWR.target.searchTarget(f, opts));
      result.lanes = raw.lanes.map(lane => ({
        label: lane.label, reason: lane.reason, ok: lane.ok,
        gaps: lane.gaps?.map(g => `${g.name}：${g.reason}`),
        ...present(lane.team, lane.byUid),
      }));
    } else if (mode === 'recommend') {
      const raw = await PCWR.recommend.searchRecommend(f, {
        ...opts,
        excludeIds: task.excludeIds,
      });
      const excludeIds = raw.excludeIds || task.excludeIds || [];
      result.excludeIds = excludeIds;
      if (raw.none || raw.skip || raw.off || raw.shut) {
        result.recommend = {
          none: !!raw.none,
          skip: !!raw.skip,
          off: !!raw.off,
          shut: !!raw.shut,
          reason: raw.reason || (raw.none ? '禁用后无合法候选' : '无推荐结果'),
          excludeIds,
        };
      } else {
        const top = ensureResult(raw);
        result.recommend = {
          ...present(top.team, top.byUid),
          rank: top.rank,
          label: top.label,
          subLabel: top.subLabel,
          excludeIds,
          gaps: (top.gaps || []).map((g) =>
            typeof g === 'string'
              ? g
              : `${g.name}${g.mega ? '（Mega）' : ''}：${g.reason}`,
          ),
        };
      }
    }
    if (extra) {
      const selected = team.length ? team : result.available?.team.map(m => m.uid);
      if (!selected?.length) throw new Error('额外复核需要手选队或可用推荐队');
      result.extra = present(await fixed(f, state, selected, start, 2000, extra, progress, check));
    }
    return result;
  });
}
