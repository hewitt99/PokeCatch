/**
 * Live-save «可打过» scan: next elite legend / elite-league tiers from Game.S.
 * Aligns with offline/CLI: 60 runs, seeds 1000..1059, threshold ≥25%.
 */
(function () {
  'use strict';
  const PCWR = (globalThis.PCWR = globalThis.PCWR || {});

  const BEATABLE_PCT = 0.25;
  const BEATABLE_RUNS = 60;
  const BEATABLE_SEED_START = 1000;
  const ROMAN = ['I', 'II', 'III', 'IV', 'V'];

  let scanJob = null;

  function isBeatable(rate) {
    return Number(rate) >= BEATABLE_PCT;
  }

  function seeds() {
    const out = [];
    for (let i = 0; i < BEATABLE_RUNS; i++) out.push(BEATABLE_SEED_START + i);
    return out;
  }

  function monLabel(m) {
    if (!m) return '?';
    const name = PCWR.bridge?.monName?.(m.id) || `#${m.id}`;
    const rank = Math.floor(+m.rank || 0);
    const shiny = m.shiny ? '✦' : '';
    return `${name}${shiny}(R${rank})`;
  }

  /** Next elite-league rows for open regions (include shut / not-yet-open). */
  function listNextEliteLeagues() {
    const N = PCWR.bridge.ns();
    const LZ = N.LegendZones;
    if (!LZ?.leagueBest) return [];
    const tiers = N.CONFIG?.ELITE?.TIERS || [1, 2, 3, 4, 5];
    const out = [];
    for (const r of N.STORY?.REGIONS || []) {
      if (!r?.key || !PCWR.bridge.regionOpen(r.key)) continue;
      try {
        const cleared = LZ.leagueBest(r.key) || 0;
        const tier = cleared + 1;
        if (!tiers.includes(tier)) continue;
        const shut = !LZ.leagueOpen?.(r.key);
        const roman = ROMAN[tier - 1] || String(tier);
        out.push({
          kind: 'league',
          key: `league:${r.key}:${tier}`,
          reg: r.key,
          tier,
          shut,
          team: `league:${r.key}`,
          title: `${PCWR.bridge.regionName(r.key)} · 宝可梦联盟 · 精英 ${roman}`,
          subtitle: PCWR.place?.formatWhere?.({
            reg: r.key,
            gym: '宝可梦联盟',
            extra: [`精英 ${roman}`, shut ? '暂未开放' : '下一档'],
          }) || `精英 ${roman}${shut ? ' · 暂未开放' : ''}`,
          cleared,
        });
      } catch {}
    }
    return out;
  }

  /**
   * Resolve eventTeams → live mons; apply eliteTeam filter for elite rules.
   */
  function resolveTeam(fight) {
    const G = PCWR.bridge.ns().Game;
    const S = G.S;
    const teamKey = fight?.team;
    const raw = teamKey ? S?.eventTeams?.[teamKey] : null;
    const gaps = [];
    if (!Array.isArray(raw) || !raw.length) {
      return {
        ok: false,
        status: 'empty',
        uids: [],
        mons: [],
        gaps: ['无专属队'],
        summary: '无队',
      };
    }
    const mons = [];
    for (const uid of raw) {
      const m = G.getMon(uid);
      if (!m) {
        gaps.push(`缺员：存档无 uid ${uid}`);
        continue;
      }
      mons.push(m);
    }
    let uids = mons.map((m) => m.uid);
    if (fight.kind === 'elite' || fight.kind === 'league') {
      try {
        if (typeof G.eliteTeam === 'function') uids = G.eliteTeam(uids);
      } catch {}
    }
    const ordered = uids.map((u) => mons.find((m) => m.uid === u)).filter(Boolean);
    if (!ordered.length) {
      return {
        ok: false,
        status: 'missing',
        uids: [],
        mons: [],
        gaps: gaps.length ? gaps : ['专属队过滤后为空'],
        summary: '缺员',
      };
    }
    const summary = ordered.map(monLabel).join(' → ');
    if (gaps.length) {
      return {
        ok: false,
        status: 'partial',
        uids: ordered.map((m) => m.uid),
        mons: ordered,
        gaps,
        summary,
      };
    }
    return {
      ok: true,
      status: 'ready',
      uids: ordered.map((m) => m.uid),
      mons: ordered,
      gaps: [],
      summary,
    };
  }

  function enrich(fight) {
    const resolved = resolveTeam(fight);
    return {
      fight,
      key: fight.key,
      kind: fight.kind,
      title: fight.title,
      subtitle: fight.subtitle,
      tier: fight.tier,
      reg: fight.reg,
      id: fight.id,
      shut: !!fight.shut,
      team: fight.team,
      teamStatus: resolved.status,
      teamSummary: resolved.summary,
      gaps: resolved.gaps,
      uids: resolved.uids,
      scannable: resolved.ok && resolved.uids.length > 0,
    };
  }

  /**
   * Live catalog: next elite legend tiers + next elite leagues.
   */
  function listCatalog() {
    if (!PCWR.bridge?.ready?.()) {
      return {
        status: 'unknown',
        reason: '还读不到存档，请先进入游戏冒险。',
        catalog: [],
        scannable: [],
        skipped: [],
      };
    }
    try {
      const elites = (PCWR.fights?.listZones?.() || []).filter((f) => f.kind === 'elite');
      const leagues = listNextEliteLeagues();
      const catalog = [...elites, ...leagues].map(enrich);
      catalog.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'elite' ? -1 : 1;
        if (a.reg !== b.reg) return String(a.reg || '').localeCompare(String(b.reg || ''));
        return (a.id || 0) - (b.id || 0) || (a.tier || 0) - (b.tier || 0);
      });
      return {
        status: 'ready',
        catalog,
        scannable: catalog.filter((r) => r.scannable),
        skipped: catalog.filter((r) => !r.scannable),
        threshold: BEATABLE_PCT,
        runs: BEATABLE_RUNS,
      };
    } catch (err) {
      return {
        status: 'unknown',
        reason: err?.message || String(err),
        catalog: [],
        scannable: [],
        skipped: [],
      };
    }
  }

  function stop() {
    if (scanJob) scanJob.stop = true;
    try {
      PCWR.wasmHost?.stop?.();
    } catch {}
  }

  function busy() {
    return !!scanJob;
  }

  /**
   * Sequential 60-run trials at real levels for each scannable row.
   */
  async function scanAll(opts = {}) {
    if (scanJob) throw new Error('已有可打过扫描在进行');
    if (PCWR.wasmHost?.busy?.()) throw new Error('已有计算正在进行，请先停止');
    const prepared = listCatalog();
    if (prepared.status !== 'ready') {
      throw new Error(prepared.reason || '无法构建可打过目录');
    }
    const rows = prepared.scannable;
    if (!rows.length) {
      return {
        ...prepared,
        results: [],
        beatable: [],
        below: [],
        skipped: prepared.skipped,
      };
    }

    const onProgress = opts.onProgress || (() => {});
    const job = { stop: false };
    scanJob = job;
    const results = [];
    try {
      const total = rows.length;
      for (let i = 0; i < rows.length; i++) {
        if (job.stop) throw new Error('stopped');
        const row = rows[i];
        const fight = row.fight;
        const G = PCWR.bridge.ns().Game;
        const inputs = row.uids
          .map((u) => G.getMon(u))
          .filter(Boolean)
          .map((m) =>
            PCWR.wasmAdapter.monToInput(m, { atCap: false }),
          );
        if (!inputs.length) {
          results.push({
            key: row.key,
            kind: row.kind,
            title: row.title,
            subtitle: row.subtitle,
            tier: row.tier,
            teamStatus: row.teamStatus,
            shut: row.shut,
            skipped: true,
            gaps: ['专属队个体已离开'],
          });
          continue;
        }
        onProgress({
          label: `可打过 ${i + 1}/${total} · ${row.title}`,
          runs: i,
          total,
        });
        const spec = PCWR.wasmAdapter.fightToSpec(fight);
        const resp = await PCWR.wasmHost.runTrials(spec, inputs, seeds());
        if (job.stop) throw new Error('stopped');
        const n = Math.floor(+(resp?.total ?? resp?.trials?.length ?? BEATABLE_RUNS));
        const wins = Math.floor(+(resp?.wins ?? 0));
        const rate = n > 0 ? wins / n : 0;
        results.push({
          key: row.key,
          kind: row.kind,
          title: row.title,
          subtitle: row.subtitle,
          tier: row.tier,
          teamKey: row.team,
          teamStatus: row.teamStatus,
          teamSummary: row.teamSummary,
          shut: row.shut,
          uids: row.uids,
          beatable: isBeatable(rate),
          threshold: BEATABLE_PCT,
          wins,
          n,
          rate,
          pct: Math.round(rate * 1000) / 10,
        });
      }
      onProgress({ label: '完成', runs: total, total });
      return {
        status: 'ready',
        threshold: BEATABLE_PCT,
        runs: BEATABLE_RUNS,
        catalog: prepared.catalog,
        results,
        beatable: results.filter((r) => r.beatable),
        below: results.filter((r) => !r.beatable && !r.skipped),
        skipped: prepared.skipped,
        at: Date.now(),
      };
    } finally {
      if (scanJob === job) scanJob = null;
    }
  }

  PCWR.beatable = {
    BEATABLE_PCT,
    BEATABLE_RUNS,
    BEATABLE_SEED_START,
    isBeatable,
    listCatalog,
    scanAll,
    stop,
    busy,
  };
})();
