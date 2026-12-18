//! Phase 2 activity modes:
//! - WorldBoss Shield (`wb:shield`): deterministic power/duration/plan & multi-team greedy+swap optimizer
//! - Candy Factory (`candy`): FNV-1a + Park-Miller LCG floor generator, full depth trial & probe floor trial
//! - Today Shiny Raid (`raid`): 2+2 ally helper utilities

use crate::battle::{run_tower_trainer_node, FightSpec, MonInput, TrialResult};
use crate::data::{GameData, StatusKind};
use crate::rng::AwayDice;
use crate::stats::{cur_hp, max_hp, Mon, StatContext};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

// ───────────────────────────────────────────────────────────────────────────
// 1. WorldBoss Shield (`a.WorldBoss` + `extension/src/sim.js:wbEvaluate`)
// ───────────────────────────────────────────────────────────────────────────

/// Exact port of `WorldBoss.power(mon)`.
pub fn wb_power(mon: &MonInput, data: &GameData) -> i32 {
    let Some(p) = data.poke(mon.id) else {
        return 0;
    };
    let shiny_mult = if mon.shiny {
        1.0 + data.cfg.shiny_stat_bonus
    } else {
        1.0
    };
    let rank_mult = data.cfg.rank_stat.powi(mon.rank as i32);
    let mult = shiny_mult * rank_mult;
    let lv = mon.level.max(1);
    let stat_of = |base: i32| -> i32 {
        let raw = ((2 * base * lv) / 100) + 5;
        ((raw as f64) * mult).floor() as i32
    };
    stat_of(p.stats.atk).max(stat_of(p.stats.spa))
}

/// Exact port of `WorldBoss.duration(team)`.
pub fn wb_duration(team: &[MonInput], data: &GameData) -> f64 {
    let total: f64 = team.iter().map(|m| wb_power(m, data) as f64).sum();
    if total <= 0.0 {
        return 0.0;
    }
    let dur = data.cfg.wb_run_s * (total / data.cfg.wb_ref).powf(data.cfg.wb_run_exp);
    dur.clamp(data.cfg.wb_min_s, data.cfg.wb_max_s)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WbPlanRow {
    pub uid: String,
    pub id: i32,
    pub power: i32,
    pub dmg: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WbPlanResult {
    pub dur: f64,
    pub dmg: i64,
    pub rows: Vec<WbPlanRow>,
}

/// JS `Math.round(x)` for non-negative numbers (half towards +inf).
#[inline]
fn js_round(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

/// Exact port of `WorldBoss.plan(team, boost, q)`.
pub fn wb_plan(team: &[MonInput], boost: f64, q: f64, data: &GameData) -> WbPlanResult {
    let dur = wb_duration(team, data);
    let spread = 1.0 + data.cfg.wb_spread * (2.0 * q - 1.0);
    let mut rows = Vec::with_capacity(team.len());
    let mut total = 0i64;
    for m in team {
        let pw = wb_power(m, data);
        let dmg = js_round((pw as f64) * data.cfg.wb_dps * dur * spread * boost);
        total += dmg;
        rows.push(WbPlanRow {
            uid: m.uid.clone(),
            id: m.id,
            power: pw,
            dmg,
        });
    }
    WbPlanResult {
        dur,
        dmg: total,
        rows,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WbTeamPlan {
    pub team: Vec<MonInput>,
    pub dur: f64,
    pub expected: i64,
    pub low: i64,
    pub high: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WbShieldResult {
    pub boost: f64,
    pub left: usize,
    pub total_expected: i64,
    pub total_low: i64,
    pub total_high: i64,
    pub teams: Vec<WbTeamPlan>,
}

fn wb_fits_team(team: &[MonInput], cand: &MonInput, data: &GameData) -> bool {
    let cb = data.poke(cand.id).map(|p| p.being_id).unwrap_or(cand.id);
    for m in team {
        if m.uid == cand.uid {
            return false;
        }
        let mb = data.poke(m.id).map(|p| p.being_id).unwrap_or(m.id);
        if mb == cb {
            return false;
        }
        if data.team_apart(m.id, cand.id) {
            return false;
        }
    }
    true
}

/// Exact port of `extension/src/sim.js:wbEvaluate` multi-team shield planner.
pub fn wb_evaluate(
    pool: &[MonInput],
    used_uids: &[String],
    left: usize,
    boost: f64,
    data: &GameData,
) -> WbShieldResult {
    let cap = data.cfg.wb_team.max(1);
    let used: HashSet<&str> = used_uids.iter().map(|s| s.as_str()).collect();
    let mut avail: Vec<(MonInput, i32)> = pool
        .iter()
        .filter(|m| !used.contains(m.uid.as_str()))
        .map(|m| (m.clone(), wb_power(m, data)))
        .filter(|(_, pw)| *pw > 0)
        .collect();
    avail.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.uid.cmp(&b.0.uid)));

    let mut picked: HashSet<String> = HashSet::new();
    let mut teams: Vec<Vec<MonInput>> = Vec::new();

    for _ in 0..left {
        let mut t: Vec<MonInput> = Vec::with_capacity(cap);
        for (m, _) in &avail {
            if t.len() >= cap {
                break;
            }
            if picked.contains(&m.uid) {
                continue;
            }
            if wb_fits_team(&t, m, data) {
                picked.insert(m.uid.clone());
                t.push(m.clone());
            }
        }
        if t.is_empty() {
            break;
        }
        teams.push(t);
    }

    // Up to 50 passes of cross-team pairwise swaps to maximize total expected damage
    if teams.len() >= 2 {
        for _ in 0..50 {
            let mut improved = false;
            for i in 0..teams.len() {
                for j in (i + 1)..teams.len() {
                    let base_dmg = wb_plan(&teams[i], boost, 0.5, data).dmg
                        + wb_plan(&teams[j], boost, 0.5, data).dmg;
                    let mut best_swap: Option<(usize, usize, i64)> = None;
                    for a in 0..teams[i].len() {
                        for b in 0..teams[j].len() {
                            let mut ti = teams[i].clone();
                            let mut tj = teams[j].clone();
                            let ma = ti.remove(a);
                            let mb = tj.remove(b);
                            if !wb_fits_team(&ti, &mb, data) || !wb_fits_team(&tj, &ma, data) {
                                continue;
                            }
                            ti.insert(a, mb);
                            tj.insert(b, ma);
                            let d = wb_plan(&ti, boost, 0.5, data).dmg
                                + wb_plan(&tj, boost, 0.5, data).dmg;
                            if d > base_dmg && best_swap.map_or(true, |(_, _, bd)| d > bd) {
                                best_swap = Some((a, b, d));
                            }
                        }
                    }
                    if let Some((a, b, _)) = best_swap {
                        let ma = teams[i][a].clone();
                        let mb = teams[j][b].clone();
                        teams[i][a] = mb;
                        teams[j][b] = ma;
                        improved = true;
                    }
                }
            }
            if !improved {
                break;
            }
        }
    }

    let mut out_teams: Vec<WbTeamPlan> = teams
        .into_iter()
        .map(|t| {
            let exp = wb_plan(&t, boost, 0.5, data);
            let lo = wb_plan(&t, boost, 0.0, data);
            let hi = wb_plan(&t, boost, 1.0, data);
            WbTeamPlan {
                team: t,
                dur: exp.dur,
                expected: exp.dmg,
                low: lo.dmg,
                high: hi.dmg,
            }
        })
        .collect();
    out_teams.sort_by(|a, b| b.expected.cmp(&a.expected));

    let total_expected = out_teams.iter().map(|t| t.expected).sum();
    let total_low = out_teams.iter().map(|t| t.low).sum();
    let total_high = out_teams.iter().map(|t| t.high).sum();

    WbShieldResult {
        boost,
        left,
        total_expected,
        total_low,
        total_high,
        teams: out_teams,
    }
}

// ───────────────────────────────────────────────────────────────────────────
// 2. Candy Factory (`a.CandyRun` + `extension/src/candy-run.js`)
// ───────────────────────────────────────────────────────────────────────────

/// Exact FNV-1a 32-bit hash `W(V)` from `a.CandyRun`.
fn fnv1a_32(s: &str) -> u32 {
    let mut h: u32 = 2166136261;
    for unit in s.encode_utf16() {
        h = (h ^ (unit as u32)).wrapping_mul(16777619);
    }
    h
}

/// Exact Park-Miller LCG `G(V)` from `a.CandyRun`.
struct ParkMiller {
    state: u64,
}

impl ParkMiller {
    fn new(seed: u32) -> Self {
        let s = (seed as u64) % 2147483647;
        Self {
            state: if s == 0 { 1 } else { s },
        }
    }

    fn next_f64(&mut self) -> f64 {
        self.state = (self.state * 16807) % 2147483647;
        (self.state as f64) / 2147483647.0
    }
}

/// Exact `CandyRun.lvAt(floor)` & `CandyRun.levelOf(floor)`.
pub fn candy_level(floor: i32, data: &GameData) -> i32 {
    let curve = &data.cfg.candy_curve;
    let mut val: f64 = 100.0;
    for i in 1..curve.len() {
        let (x0, y0) = (curve[i - 1].0 as f64, curve[i - 1].1 as f64);
        let (x1, y1) = (curve[i].0 as f64, curve[i].1 as f64);
        if (floor as f64) <= x1 {
            val = y0 + (y1 - y0) * ((floor as f64) - x0) / (x1 - x0);
            break;
        }
    }
    (val.floor() as i32).min(100)
}

/// Exact `CandyRun.rankOf(floor)`.
pub fn candy_rank(floor: i32, data: &GameData) -> u8 {
    if floor < data.cfg.candy_rank_from {
        return 0;
    }
    let step = data.cfg.candy_rank_every.max(1);
    let r = 1 + (floor - data.cfg.candy_rank_from) / step;
    (r as u8).min(data.cfg.rank_max)
}

/// Exact `CandyRun.statMultOf(floor)`.
pub fn candy_stat_mult(floor: i32, data: &GameData) -> f64 {
    let cap_floor =
        data.cfg.candy_rank_from + ((data.cfg.rank_max as i32) - 1) * data.cfg.candy_rank_every;
    let over = (floor - cap_floor).max(0) as f64;
    1.0 + data.cfg.candy_over_after * over
}

/// Exact `CandyRun.poolOf(type, dexMax)` with `[151, 251, 386, 493]` expansion fallback.
pub fn candy_pool(candy_type: &str, dex_max: i32, data: &GameData) -> Vec<i32> {
    let Some(&ty) = data.type_by_name.get(candy_type) else {
        return Vec::new();
    };
    let steps = [151, 251, 386, 493];
    let mut cap = dex_max.max(151);

    loop {
        let matching: Vec<i32> = data
            .pokemon
            .iter()
            .filter(|p| {
                p.id <= cap && !p.legendary && !p.mythical && !p.baby && p.has_type(ty)
            })
            .map(|p| p.id)
            .collect();

        let final_stage: Vec<i32> = matching
            .iter()
            .copied()
            .filter(|&id| {
                !data
                    .evolutions
                    .get(&id)
                    .map_or(false, |evos| evos.iter().any(|e| e.to <= cap))
            })
            .collect();

        let chosen = if final_stage.len() >= data.cfg.candy_size {
            final_stage
        } else {
            matching
        };

        if !chosen.is_empty() {
            return chosen;
        }
        if let Some(&next_cap) = steps.iter().find(|&&s| s > cap) {
            cap = next_cap;
        } else {
            return Vec::new();
        }
    }
}

/// Exact `CandyRun.floorOf(floor, {day, type})` trainer team `[id, level, 0]` and class index.
pub fn candy_floor_spec(
    day: &str,
    candy_type: &str,
    floor: i32,
    dex_max: i32,
    data: &GameData,
) -> (Vec<(i32, i32, u8)>, usize) {
    let pool = candy_pool(candy_type, dex_max, data);
    if pool.is_empty() {
        return (Vec::new(), 0);
    }
    let seed = fnv1a_32(&format!("candy|{}|{}", day, floor));
    let mut lcg = ParkMiller::new(seed);
    let lv = candy_level(floor, data);
    let mut team = Vec::with_capacity(data.cfg.candy_size);
    for _ in 0..data.cfg.candy_size {
        let idx = ((lcg.next_f64() * (pool.len() as f64)).floor() as usize).min(pool.len() - 1);
        team.push((pool[idx], lv, 0));
    }
    let cls_len = data.candy_trainer_classes.len().max(1);
    let cls_idx = ((lcg.next_f64() * (cls_len as f64)).floor() as usize).min(cls_len - 1);
    (team, cls_idx)
}

/// Exact `a.STORY.trainerName(cls)` RNG consumption (1 roll normally; 2+ rolls for `duo` classes).
fn consume_trainer_name_rng(cls_idx: usize, data: &GameData, rng: &mut AwayDice) {
    let (is_f, is_duo) = data
        .candy_trainer_classes
        .get(cls_idx)
        .copied()
        .unwrap_or((false, false));
    let n = if is_f {
        data.trainer_names_f_len.max(1)
    } else {
        data.trainer_names_len.max(1)
    };
    let a = ((rng.next_f64() * (n as f64)).floor() as usize).min(n - 1);
    if is_duo && n > 1 {
        let mut b = ((rng.next_f64() * (n as f64)).floor() as usize).min(n - 1);
        while b == a {
            b = ((rng.next_f64() * (n as f64)).floor() as usize).min(n - 1);
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CandyTrialResult {
    pub seed: i32,
    pub floor: i32,
    pub wipe: bool,
    pub steps: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Exact port of `extension/src/candy-run.js:trialCandyRun` (full depth run until wipe).
pub fn run_candy_trial(
    fight: &FightSpec,
    team_inputs: &[MonInput],
    seed: i32,
    data: &GameData,
) -> CandyTrialResult {
    if team_inputs.is_empty() {
        return CandyTrialResult {
            seed,
            floor: 0,
            wipe: true,
            steps: 0,
            error: Some("队伍为空".to_string()),
        };
    }

    let day = fight.candy_day.as_deref().unwrap_or("2026-01-01");
    let ctype = fight.candy_type.as_deref().unwrap_or("normal");
    let start = fight.candy_start.unwrap_or(1).max(1);
    let max_cap = fight.candy_max_floor.unwrap_or(300).max(start);
    let dex_max = fight.candy_dex_max.unwrap_or(151).max(151);
    // In `Adventure.ma(u)`, `We = x.tower ? null : i.regionOf(x.chapter)?.key` (no triple_regions in tower)
    let reg = "";

    let trainer_key = fight.trainer_key.as_deref().unwrap_or(":");
    let seed_key = format!("pcwr|candy|{}|{}", fight.key, seed);
    let mut rng = AwayDice::new(trainer_key, &seed_key, data.fo);

    let ctx = StatContext {
        zone_level_cap: None,
        elite_tier_cap: 0,
        shiny_bonus_by_region: fight.shiny_bonuses.clone(),
        ally_shiny_bonus_override: None,
        use_hp_boost: true,
    };

    // CandyRun copies team at MAX_LEVEL (min(100, lv)) with uid `"c:" + src.uid`
    let mut team: Vec<Mon> = team_inputs
        .iter()
        .take(data.cfg.candy_team)
        .map(|m| {
            let mut copy = m.clone();
            copy.uid = format!("c:{}", m.uid);
            copy.level = data.cfg.max_level;
            let mut mon = copy.to_mon(data);
            mon.hp = Some(max_hp(&mon, &ctx, data));
            mon
        })
        .collect();

    let step_mod = data.cfg.candy_step.max(1);
    let camp_mod = data.cfg.candy_camp.max(1);

    let mut floor = start;
    let mut max_floor = start;
    let mut total_steps = 0i32;
    let step_limit = 80000i32;

    // `A.startTower(true, 'candy', start)` -> `ka()` -> `floorNode(start)`
    let mut cur_spec = if floor % step_mod != 0 {
        let sp = candy_floor_spec(day, ctype, floor, dex_max, data);
        consume_trainer_name_rng(sp.1, data, &mut rng);
        Some(sp)
    } else {
        None
    };

    while total_steps < step_limit && floor <= max_cap {
        max_floor = max_floor.max(floor);

        if floor % step_mod == 0 {
            // Non-combat `"candy"` reward node: 1 step clears floor & heals on camp
            total_steps += 1;
            if floor % camp_mod == 0 {
                for m in team.iter_mut() {
                    m.hp = Some(max_hp(m, &ctx, data));
                    m.status = StatusKind::None;
                    m.sleep = 0;
                    m.confused = 0;
                    m.bit = 0;
                    m.lost = 0;
                    m.st_cap = None;
                }
            }
            if !team.iter().any(|m| cur_hp(m, &ctx, data) > 0) {
                return CandyTrialResult {
                    seed,
                    floor,
                    wipe: false,
                    steps: total_steps,
                    error: None,
                };
            }
            floor += 1;
            cur_spec = if floor % step_mod != 0 {
                let sp = candy_floor_spec(day, ctype, floor, dex_max, data);
                consume_trainer_name_rng(sp.1, data, &mut rng);
                Some(sp)
            } else {
                None
            };
            continue;
        }

        let foe_team = cur_spec
            .take()
            .map(|(t, _)| t)
            .unwrap_or_else(|| candy_floor_spec(day, ctype, floor, dex_max, data).0);
        if foe_team.is_empty() {
            return CandyTrialResult {
                seed,
                floor,
                wipe: true,
                steps: total_steps,
                error: Some(format!("糖果工厂属性池为空: {}", ctype)),
            };
        }
        let rank = candy_rank(floor, data);
        let stat_mult = candy_stat_mult(floor, data);

        let budget = (step_limit - total_steps).max(1);
        let out = run_tower_trainer_node(
            foe_team,
            rank,
            stat_mult,
            reg,
            &mut team,
            &ctx,
            data,
            &mut rng,
            budget,
            fight.casino_ok.unwrap_or(false),
        );
        total_steps += out.steps;

        if out.err {
            return CandyTrialResult {
                seed,
                floor: max_floor,
                wipe: true,
                steps: total_steps,
                error: Some("步数超限".to_string()),
            };
        }
        if !out.won {
            // In `Adventure.step`, tower wipe emits `towerEnd` (recorded by `candy-run.js` as `wipe: false`)
            return CandyTrialResult {
                seed,
                floor,
                wipe: false,
                steps: total_steps,
                error: None,
            };
        }

        // Won floor! Next step calls `Fe()` -> `bs()` -> `CandyRun.cleared()`
        total_steps += 1;
        if floor % camp_mod == 0 {
            for m in team.iter_mut() {
                m.hp = Some(max_hp(m, &ctx, data));
                m.status = StatusKind::None;
                m.sleep = 0;
                m.confused = 0;
                m.bit = 0;
                m.lost = 0;
                m.st_cap = None;
            }
        }
        if !team.iter().any(|m| cur_hp(m, &ctx, data) > 0) {
            return CandyTrialResult {
                seed,
                floor,
                wipe: false,
                steps: total_steps,
                error: None,
            };
        }
        floor += 1;
        cur_spec = if floor % step_mod != 0 {
            let sp = candy_floor_spec(day, ctype, floor, dex_max, data);
            consume_trainer_name_rng(sp.1, data, &mut rng);
            Some(sp)
        } else {
            None
        };
    }

    CandyTrialResult {
        seed,
        floor: max_floor,
        wipe: false,
        steps: total_steps,
        error: None,
    }
}

/// Exact port of `extension/src/candy-run.js:trialCandyFloor` (single probe floor for screening).
pub fn run_candy_floor_trial(
    fight: &FightSpec,
    team_inputs: &[MonInput],
    probe_floor: i32,
    seed: i32,
    data: &GameData,
) -> TrialResult {
    if team_inputs.is_empty() {
        return TrialResult {
            seed,
            win: false,
            prog: 0.0,
            steps: 0,
            xp: None,
            error: Some("队伍为空".to_string()),
            trace: Vec::new(),
        };
    }

    let day = fight.candy_day.as_deref().unwrap_or("2026-01-01");
    let ctype = fight.candy_type.as_deref().unwrap_or("normal");
    let start = fight.candy_start.unwrap_or(1).max(1);
    let dex_max = fight.candy_dex_max.unwrap_or(151).max(151);
    let probe = probe_floor.max(1);
    let step_mod = data.cfg.candy_step.max(1);
    let _ = fight.reg.as_str();

    if probe % step_mod == 0 {
        return TrialResult {
            seed,
            win: true,
            prog: 1.0,
            steps: 0,
            xp: None,
            error: None,
            trace: Vec::new(),
        };
    }

    let trainer_key = fight.trainer_key.as_deref().unwrap_or(":");
    let seed_key = format!("pcwr|candy-f|{}|{}|{}", fight.key, probe, seed);
    let mut rng = AwayDice::new(trainer_key, &seed_key, data.fo);

    // `startTower(true, 'candy', start)` -> `floorNode(start)`
    if start % step_mod != 0 {
        let sp = candy_floor_spec(day, ctype, start, dex_max, data);
        consume_trainer_name_rng(sp.1, data, &mut rng);
    }
    // `CR.floorNode(probe)` -> `trainerName`
    let (foe_team, probe_cls) = candy_floor_spec(day, ctype, probe, dex_max, data);
    consume_trainer_name_rng(probe_cls, data, &mut rng);

    let ctx = StatContext {
        zone_level_cap: None,
        elite_tier_cap: 0,
        shiny_bonus_by_region: fight.shiny_bonuses.clone(),
        ally_shiny_bonus_override: None,
        use_hp_boost: true,
    };

    let mut team: Vec<Mon> = team_inputs
        .iter()
        .take(data.cfg.candy_team)
        .map(|m| {
            let mut copy = m.clone();
            copy.uid = format!("c:{}", m.uid);
            copy.level = data.cfg.max_level;
            let mut mon = copy.to_mon(data);
            mon.hp = Some(max_hp(&mon, &ctx, data));
            mon
        })
        .collect();

    if foe_team.is_empty() {
        return TrialResult {
            seed,
            win: false,
            prog: 0.0,
            steps: 0,
            xp: None,
            error: Some(format!("糖果工厂属性池为空: {}", ctype)),
            trace: Vec::new(),
        };
    }

    let out = run_tower_trainer_node(
        foe_team,
        candy_rank(probe, data),
        candy_stat_mult(probe, data),
        "",
        &mut team,
        &ctx,
        data,
        &mut rng,
        20000,
        fight.casino_ok.unwrap_or(false),
    );

    TrialResult {
        seed,
        win: out.won,
        prog: out.prog,
        steps: out.steps,
        xp: None,
        error: if out.err {
            Some("步数超限".to_string())
        } else {
            None
        },
        trace: Vec::new(),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CandyDepthSummary {
    pub runs: usize,
    pub mean_floor: f64,
    pub p50: i32,
    pub min_floor: i32,
    pub max_floor: i32,
    pub reach_10: f64,
    pub reach_20: f64,
    pub reach_40: f64,
    pub trials: Vec<CandyTrialResult>,
}

pub fn summarize_candy_depth(trials: Vec<CandyTrialResult>) -> CandyDepthSummary {
    let n = trials.len();
    if n == 0 {
        return CandyDepthSummary {
            runs: 0,
            mean_floor: 0.0,
            p50: 0,
            min_floor: 0,
            max_floor: 0,
            reach_10: 0.0,
            reach_20: 0.0,
            reach_40: 0.0,
            trials,
        };
    }
    let mut floors: Vec<i32> = trials.iter().map(|t| t.floor).collect();
    floors.sort_unstable();
    let sum: i64 = floors.iter().map(|&f| f as i64).sum();
    let mean_floor = (sum as f64) / (n as f64);
    let p50 = floors[n / 2];
    let min_floor = floors[0];
    let max_floor = floors[n - 1];
    let reach = |th: i32| -> f64 {
        (floors.iter().filter(|&&f| f >= th).count() as f64) / (n as f64)
    };
    CandyDepthSummary {
        runs: n,
        mean_floor,
        p50,
        min_floor,
        max_floor,
        reach_10: reach(10),
        reach_20: reach(20),
        reach_40: reach(40),
        trials,
    }
}
