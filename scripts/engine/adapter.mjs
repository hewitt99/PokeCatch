// A facade for the extension modules in the disposable engine page only.
// The native namespace and the real Game.S are never replaced.
export async function withSnapshot(N, state, names, level, when, execute) {
  const G = N.Game;
  const bridge = PCWR.bridge;
  let failure;
  let trace;
  function check() {
    if (failure) throw failure;
  }
  function fail(reason) {
    failure ??= new Error(`${trace?.seed || '沙箱'}：${reason}`);
  }
  function enter(copy, fn) {
    check();
    return G.sandbox(copy, () => {
      G.setClock(when);
      try {
        const result = fn();
        if (result?.then) throw new Error('沙箱仅接受同步操作');
        if (trace && (!trace.battle || trace.steps < 2))
          fail(`未正常开战（${trace.steps} 步退出），请核对场次、阶段和队伍`);
        if (trace && !trace.settled) fail('未收到结算事件，已停止统计');
        check();
        return result;
      } catch (e) {
        if (trace) fail(e.message);
        throw e;
      } finally {
        trace = null;
        G.setDice(null);
        G.setClock(null);
      }
    });
  }
  function call(target, key, args) {
    if (target === G && key === 'setClock') return G.setClock(args[0] ?? when);
    if (target === G && key === 'awayDice') {
      trace = { seed: args[0], steps: 0, battle: false, settled: false };
      // The extension normally caps all levels. Restore the imported ones
      // only on a freshly deserialized trial, including raid and candy teams.
      if (level === 'real') {
        for (const m of G.S.mons) if (m && names.has(m.uid)) m.level = names.get(m.uid).level;
      }
      G.S.eventTeams = { ...state.eventTeams, ...G.S.eventTeams };
    }
    if (trace && target === G && key === 'healTeam')
      G.S.eventTeams = { ...state.eventTeams, ...G.S.eventTeams };
    if (trace && target === N.Adventure && key === 'step') {
      trace.steps++;
      trace.battle ||= !!G.S.adv.battle;
      let events;
      try { events = target.step(...args); }
      catch (e) { fail(e.message); throw e; }
      trace.settled = events?.some(e =>
        ['victory','defeat','fled','towerEnd','towerFloor','raidOver','raidDone'].includes(e.type));
      return events;
    }
    const value = target[key](...args);
    if (trace && target === N.Adventure && ['startZone','startRaid','startTower'].includes(key) && !value)
      fail(`引擎拒绝 ${key}，请核对活动快照与资格`);
    return value;
  }
  function facade(target) {
    const methods = new Map();
    return new Proxy({}, {
      get(_, key) {
        if (target === G && key === 'S') return G.inSandbox() ? G.S : state;
        if (target === G && key === 'sandbox') return enter;
        if (typeof target[key] !== 'function') return target[key];
        if (!methods.has(key)) methods.set(key, (...args) => G.inSandbox()
          ? call(target, key, args) : enter(state, () => call(target, key, args)));
        return methods.get(key);
      },
    });
  }
  // Development publishes a non-enumerable namespace; spread would drop
  // CONFIG, STORY, FORMS and other shared read-only tables.
  const overrides = new Map();
  const ns = new Proxy({}, { get: (_, key) => overrides.get(key) ?? N[key] });
  for (const key of ['Game','Adventure','WorldBoss','Raids','CandyRun','LegendZones','MegaRaid','MegaChapters','DAYTIME']) {
    if (N[key]) overrides.set(key, facade(N[key]));
  }
  PCWR.bridge = {
    ...bridge, ns: () => ns, adv: () => ns.Adventure.ensure(),
    regionOpen: reg => G.inSandbox() ? bridge.regionOpen(reg) : enter(state, () => bridge.regionOpen(reg)),
  };
  try {
    const result = await execute(ns, check);
    check();
    return result;
  } finally {
    PCWR.bridge = bridge;
  }
}
