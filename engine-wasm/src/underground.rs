//! Underground expedition (`a.Underground.simulate`) — floor plan + depth trials.
//! Mirrors candy factory: probe floor screen + full-run Monte Carlo.

use crate::battle::{run_tower_trainer_node, FightSpec, MonInput, TrialResult};
use crate::data::{GameData, StatusKind, UnderConfig, UnderTheme};
use crate::rng::AwayDice;
use crate::stats::{cur_hp, max_hp, Mon, StatContext};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug)]
enum UnderNode {
    Heal {
        floor: i32,
    },
    Wild {
        id: i32,
        level: i32,
        rank: u8,
        stat_mult: f64,
        floor: i32,
    },
    Guard {
        id: i32,
        level: i32,
        rank: u8,
        stat_mult: f64,
        floor: i32,
    },
}

fn node_floor(n: &UnderNode) -> i32 {
    match n {
        UnderNode::Heal { floor } => *floor,
        UnderNode::Wild { floor, .. } | UnderNode::Guard { floor, .. } => *floor,
    }
}

#[inline]
pub fn under_level(floor: i32, cfg: &UnderConfig) -> i32 {
    (cfg.lv0 as f64 + (floor as f64 - 1.0) * cfg.step)
        .round()
        .clamp(1.0, 100.0) as i32
}

/// `Se(floor)` stat multiplier (FOE_RANKS path when present).
pub fn under_stat_mult(floor: i32, cfg: &UnderConfig) -> f64 {
    if cfg.foe_ranks_from > 0 {
        let cap_floor = cfg.foe_ranks_from + (cfg.rank_max as i32) * cfg.foe_ranks_every;
        return 1.0 + ((floor - cap_floor).max(0) as f64) * cfg.foe_ranks_after;
    }
    let ke = (((100 - cfg.lv0) as f64) / cfg.step).ceil() as i32 + 1;
    let deep = if cfg.deep_from > 0 {
        cfg.deep_from
    } else {
        i32::MAX
    };
    let deep2 = cfg.deep2_from.max(deep);
    1.0 + ((floor.min(deep) - ke).max(0) as f64) * cfg.over
        + ((floor.min(deep2) - deep).max(0) as f64) * cfg.deep_over
        + ((floor - deep2).max(0) as f64) * cfg.deep2_over
}

/// Expected foe rank band at floor (`ve`).
fn foe_rank_roll(floor: i32, cfg: &UnderConfig, rng: &mut AwayDice) -> u8 {
    if cfg.foe_ranks_from <= 0 || floor < cfg.foe_ranks_from {
        return 0;
    }
    let bt = (floor - cfg.foe_ranks_from) as f64 / (cfg.foe_ranks_every.max(1) as f64);
    let max_r = cfg.rank_max;
    if bt >= max_r as f64 {
        return max_r;
    }
    let low = bt.floor() as u8;
    let high = (low + 1).min(max_r);
    let p = bt.fract();
    if p >= 1.0 - f64::EPSILON || low == high || rng.next_f64() < p {
        high
    } else {
        low
    }
}

fn theme_of<'a>(fight: &FightSpec, data: &'a GameData) -> &'a UnderTheme {
    let key = fight
        .under_theme
        .as_deref()
        .unwrap_or_else(|| data.under.themes.first().map(|t| t.key.as_str()).unwrap_or("flooded"));
    data.under
        .themes
        .iter()
        .find(|t| t.key == key)
        .or_else(|| data.under.themes.first())
        .expect("UNDERGROUND.THEMES non-empty")
}

/// Theme type pool within `[lo, hi]` — exact port of client `Underground` `O(lo,hi,theme)`.
/// Filters: !legendary !mythical !baby !unique, theme type overlap, no in-range evolution target in DEX.
fn type_pool(lo: i32, hi: i32, theme: &UnderTheme, data: &GameData) -> Vec<i32> {
    let mut out = Vec::new();
    for p in &data.pokemon {
        if p.id < lo || p.id > hi {
            continue;
        }
        // Client `O`: !legendary !mythical !baby !unique. Mega ids sit outside normal dex caps.
        // `unique` is rare costume forms (not in game_data yet); legendary/mythical/baby cover the rest.
        if p.legendary || p.mythical || p.baby {
            continue;
        }
        if !theme.types.iter().any(|&t| p.has_type(t)) {
            continue;
        }
        let evolves_in_range = data.evolutions.get(&p.id).map_or(false, |evs| {
            evs.iter()
                .any(|e| e.to <= hi && data.poke(e.to).is_some())
        });
        if evolves_in_range {
            continue;
        }
        out.push(p.id);
    }
    out
}

/// Wild + guard pools (`Z(theme)`).
fn under_pools(theme: &UnderTheme, dex_max: i32, data: &GameData) -> (Vec<i32>, Vec<i32>) {
    let cap = dex_max.max(151);
    let wild = type_pool(1, cap, theme, data);
    let sinnoh = data
        .regions
        .iter()
        .find(|r| r.key == "sinnoh")
        .and_then(|r| r.dex)
        .unwrap_or((387, 493));
    let mut guard = type_pool(sinnoh.0, sinnoh.1, theme, data);
    guard.sort_by(|a, b| {
        let ba = data.poke(*a).map(|p| p.bst).unwrap_or(0);
        let bb = data.poke(*b).map(|p| p.bst).unwrap_or(0);
        bb.cmp(&ba)
    });
    guard.truncate(data.under.guard_pool.max(1));
    let wild = if wild.is_empty() {
        guard.clone()
    } else {
        wild
    };
    let guard = if guard.is_empty() {
        wild.clone()
    } else {
        guard
    };
    (wild, guard)
}

fn pick(pool: &[i32], rng: &mut AwayDice) -> i32 {
    if pool.is_empty() {
        return 0;
    }
    let i = (rng.next_f64() * pool.len() as f64).floor() as usize;
    pool[i.min(pool.len() - 1)]
}

/// Build expedition node list from `start` (`da`).
fn build_plan(
    theme: &UnderTheme,
    start: i32,
    dex_max: i32,
    data: &GameData,
    rng: &mut AwayDice,
) -> Vec<UnderNode> {
    let cfg = &data.under;
    let (wild, guard) = under_pools(theme, dex_max, data);
    let mut nodes = Vec::new();
    let floors = cfg.floors.max(1);
    for floor in 1..=floors {
        if floor < start {
            continue;
        }
        let lv = under_level(floor, cfg);
        let sm = under_stat_mult(floor, cfg);
        let id = pick(&wild, rng);
        let rank = foe_rank_roll(floor, cfg, rng);
        nodes.push(UnderNode::Wild {
            id,
            level: lv,
            rank,
            stat_mult: sm,
            floor,
        });

        // EXTRA_FIGHTS
        if cfg.extra_from > 0 && floor > cfg.extra_from {
            let span = (cfg.extra_to - cfg.extra_from).max(1) as f64;
            let vs = cfg.extra_max * ((floor - cfg.extra_from) as f64 / span).min(1.0);
            let mut n = vs.floor() as i32;
            if vs.fract() > 0.0 && rng.next_f64() < vs.fract() {
                n += 1;
            }
            for _ in 0..n {
                let eid = pick(&wild, rng);
                let er = foe_rank_roll(floor, cfg, rng);
                nodes.push(UnderNode::Wild {
                    id: eid,
                    level: lv,
                    rank: er,
                    stat_mult: sm,
                    floor,
                });
            }
        }

        if rng.next_f64() < cfg.camp {
            nodes.push(UnderNode::Heal { floor });
        }

        if cfg.guard_every > 0 && floor % cfg.guard_every == 0 {
            nodes.push(UnderNode::Heal { floor });
            let gid = pick(&guard, rng);
            // Guard uses high end of rank band when present
            let gr = {
                if cfg.foe_ranks_from <= 0 || floor < cfg.foe_ranks_from {
                    0
                } else {
                    let bt = (floor - cfg.foe_ranks_from) as f64
                        / (cfg.foe_ranks_every.max(1) as f64);
                    if bt >= cfg.rank_max as f64 {
                        cfg.rank_max
                    } else {
                        (bt.floor() as u8 + 1).min(cfg.rank_max)
                    }
                }
            };
            nodes.push(UnderNode::Guard {
                id: gid,
                level: lv,
                rank: gr,
                stat_mult: sm * cfg.guard_mult,
                floor,
            });
        }
    }
    nodes
}

fn fisher_yates_team(team: &mut [Mon], rng: &mut AwayDice) {
    let n = team.len();
    if n < 2 {
        return;
    }
    for i in (1..n).rev() {
        let j = (rng.next_f64() * (i as f64 + 1.0)).floor() as usize;
        team.swap(i, j.min(i));
    }
}

fn fisher_yates_idxs(idxs: &mut [usize], rng: &mut AwayDice) {
    let n = idxs.len();
    if n < 2 {
        return;
    }
    for i in (1..n).rev() {
        let j = (rng.next_f64() * (i as f64 + 1.0)).floor() as usize;
        idxs.swap(i, j.min(i));
    }
}

fn heal_team(team: &mut [Mon], ctx: &StatContext, data: &GameData) {
    for m in team.iter_mut() {
        m.hp = Some(max_hp(m, ctx, data));
        m.status = StatusKind::None;
        m.sleep = 0;
        m.confused = 0;
        m.bit = 0;
        m.lost = 0;
        m.st_cap = None;
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnderHpSample {
    pub floor: i32,
    pub hps: Vec<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnderTrialResult {
    pub seed: i32,
    pub floor: i32,
    pub wipe: bool,
    pub steps: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lost: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Per-cleared-floor ally HP ratios (same indexing idea as game `simulate` `hp`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hp_trace: Vec<UnderHpSample>,
}

/// Compact plan row for oracle ↔ WASM parity (`foes` / camps / ranks).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnderPlanFoe {
    pub floor: i32,
    pub id: i32,
    pub rank: u8,
    pub kind: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnderPlanDump {
    pub theme: String,
    pub start: i32,
    pub dex_max: i32,
    pub wild_len: usize,
    pub guard_len: usize,
    pub wild_head: Vec<i32>,
    pub foes: Vec<(i32, i32)>,
    pub camps: Vec<i32>,
    pub ranks: Vec<(i32, u8)>,
    pub gfoes: Vec<(i32, i32)>,
    pub granks: Vec<(i32, u8)>,
}

/// Build the same floor plan `Underground.simulate` uses (`da` + `Z`), without combat.
pub fn dump_under_plan(fight: &FightSpec, seed: i32, data: &GameData) -> UnderPlanDump {
    let theme = theme_of(fight, data);
    let start = fight.under_start.unwrap_or(1).max(1);
    let dex_max = fight.under_dex_max.unwrap_or(493).max(151);
    let trainer_key = fight.trainer_key.as_deref().unwrap_or(":");
    let run_id = format!("pcwr|under|{}", seed);
    let mut plan_rng = AwayDice::new(trainer_key, &format!("under|{}|plan", run_id), data.fo);
    let (wild, guard) = under_pools(theme, dex_max, data);
    let nodes = build_plan(theme, start, dex_max, data, &mut plan_rng);

    let mut foes = Vec::new();
    let mut camps = Vec::new();
    let mut ranks = Vec::new();
    let mut gfoes = Vec::new();
    let mut granks = Vec::new();
    let mut seen_floor_foe = std::collections::HashSet::new();
    for n in &nodes {
        match n {
            UnderNode::Heal { floor } => camps.push(*floor),
            UnderNode::Wild {
                id, floor, rank, ..
            } => {
                if seen_floor_foe.insert(*floor) {
                    foes.push((*floor, *id));
                    if *rank > 0 {
                        ranks.push((*floor, *rank));
                    }
                }
            }
            UnderNode::Guard {
                id, floor, rank, ..
            } => {
                gfoes.push((*floor, *id));
                if *rank > 0 {
                    granks.push((*floor, *rank));
                }
            }
        }
    }
    UnderPlanDump {
        theme: theme.key.clone(),
        start,
        dex_max,
        wild_len: wild.len(),
        guard_len: guard.len(),
        wild_head: wild.iter().take(15).copied().collect(),
        foes,
        camps,
        ranks,
        gfoes,
        granks,
    }
}

/// Full expedition until wipe or floor cap — port of `Underground.simulate` combat loop.
pub fn run_under_trial(
    fight: &FightSpec,
    team_inputs: &[MonInput],
    seed: i32,
    data: &GameData,
) -> UnderTrialResult {
    let cfg = &data.under;
    let team_n = cfg.team.max(1);
    if team_inputs.is_empty() {
        return UnderTrialResult {
            seed,
            floor: 0,
            wipe: true,
            steps: 0,
            lost: None,
            error: Some("队伍为空".to_string()),
            hp_trace: Vec::new(),
        };
    }

    let theme = theme_of(fight, data);
    let start = fight.under_start.unwrap_or(1).max(1);
    let dex_max = fight.under_dex_max.unwrap_or(493).max(151);
    let max_floor = fight
        .under_max_floor
        .unwrap_or(cfg.floors)
        .max(start)
        .min(cfg.floors);

    let trainer_key = fight.trainer_key.as_deref().unwrap_or(":");
    let run_id = format!("pcwr|under|{}", seed);
    let mut plan_rng = AwayDice::new(trainer_key, &format!("under|{}|plan", run_id), data.fo);
    let mut fight_rng = AwayDice::new(trainer_key, &format!("under|{}|fight", run_id), data.fo);

    let nodes = build_plan(theme, start, dex_max, data, &mut plan_rng);

    let ctx = StatContext {
        zone_level_cap: None,
        elite_tier_cap: 0,
        shiny_bonus_by_region: fight.shiny_bonuses.clone(),
        ally_shiny_bonus_override: None,
        use_hp_boost: true,
    };

    let force_max = fight.under_force_max_level.unwrap_or(true);
    // Preserve input order for hp_trace (game indexes by uid; we keep original slots).
    let mut team: Vec<Mon> = team_inputs
        .iter()
        .take(team_n)
        .map(|m| {
            let mut copy = m.clone();
            if force_max {
                copy.level = data.cfg.max_level;
            }
            let mut mon = copy.to_mon(data);
            mon.hp = Some(max_hp(&mon, &ctx, data));
            mon
        })
        .collect();
    let uid_order: Vec<String> = team.iter().map(|m| m.uid.clone()).collect();

    // Game `simulate` keeps `S.road` as a same-length uid array and Fisher–Yates
    // shuffles BOTH `team` and `road` before every non-battle step.
    let mut road: Vec<usize> = (0..team.len()).collect();

    // Game `Xt`: last fully cleared floor (`floorAt[nextNode] - 1` after each advance).
    let mut max_reached = start.saturating_sub(1);
    let mut total_steps = 0i32;
    let step_limit = 200_000i32;
    let mut hp_trace: Vec<UnderHpSample> = Vec::new();

    let hps_by_uid = |team: &[Mon]| -> Vec<f64> {
        let by_uid: std::collections::HashMap<&str, f64> = team
            .iter()
            .map(|m| {
                let mh = max_hp(m, &ctx, data).max(1) as f64;
                let ratio = ((cur_hp(m, &ctx, data) as f64 / mh) * 100.0).round() / 100.0;
                (m.uid.as_str(), ratio)
            })
            .collect();
        uid_order
            .iter()
            .map(|u| by_uid.get(u.as_str()).copied().unwrap_or(0.0))
            .collect()
    };

    let push_hp = |team: &[Mon], floor: i32, trace: &mut Vec<UnderHpSample>| {
        let hps = hps_by_uid(team);
        if trace.last().map(|s| s.floor) != Some(floor) {
            trace.push(UnderHpSample { floor, hps });
        } else if let Some(last) = trace.last_mut() {
            last.hps = hps;
        }
    };

    for (idx, node) in nodes.iter().enumerate() {
        if total_steps >= step_limit {
            return UnderTrialResult {
                seed,
                floor: max_reached,
                wipe: true,
                steps: total_steps,
                lost: None,
                error: Some("步数超限".to_string()),
                hp_trace,
            };
        }

        // Match simulate: `for (team|road) S[ht]=F(S[ht])` when !battle
        fisher_yates_team(&mut team, &mut fight_rng);
        fisher_yates_idxs(&mut road, &mut fight_rng);

        let fight_ok = match node {
            UnderNode::Heal { .. } => {
                total_steps += 1;
                heal_team(&mut team, &ctx, data);
                true
            }
            UnderNode::Wild {
                id,
                level,
                rank,
                stat_mult,
                floor,
            }
            | UnderNode::Guard {
                id,
                level,
                rank,
                stat_mult,
                floor,
            } => {
                if *id <= 0 {
                    return UnderTrialResult {
                        seed,
                        floor: max_reached,
                        wipe: true,
                        steps: total_steps,
                        lost: None,
                        error: Some("地下通道属性池为空".to_string()),
                        hp_trace,
                    };
                }
                let is_guard = matches!(node, UnderNode::Guard { .. });
                let foe = vec![(*id, *level, *rank)];
                let budget = (step_limit - total_steps).max(1);
                let casino_ok = fight.casino_ok.unwrap_or(false);
                let out = run_tower_trainer_node(
                    foe,
                    0,
                    *stat_mult,
                    "",
                    &mut team,
                    &ctx,
                    data,
                    &mut fight_rng,
                    budget,
                    casino_ok,
                );
                total_steps += out.steps;
                if out.err {
                    return UnderTrialResult {
                        seed,
                        floor: max_reached,
                        wipe: true,
                        steps: total_steps,
                        lost: None,
                        error: Some("步数超限".to_string()),
                        hp_trace,
                    };
                }
                if !out.won {
                    return UnderTrialResult {
                        seed,
                        floor: max_reached,
                        wipe: true,
                        steps: total_steps,
                        lost: Some(if is_guard {
                            "guard".into()
                        } else {
                            "wild".into()
                        }),
                        error: None,
                        hp_trace,
                    };
                }
                let _ = floor;
                if !team.iter().any(|m| cur_hp(m, &ctx, data) > 0) {
                    return UnderTrialResult {
                        seed,
                        floor: max_reached,
                        wipe: true,
                        steps: total_steps,
                        lost: Some("wild".into()),
                        error: None,
                        hp_trace,
                    };
                }
                true
            }
        };

        if !fight_ok {
            break;
        }

        // After advancing past this node: Da = floorAt[next] - 1 (game simulate).
        let next_floor = nodes
            .get(idx + 1)
            .map(node_floor)
            .unwrap_or(cfg.floors + 1);
        let da = next_floor - 1;
        if da > max_reached {
            max_reached = da;
            push_hp(&team, max_reached, &mut hp_trace);
        }
        if max_reached >= max_floor {
            max_reached = max_reached.min(max_floor);
            break;
        }
    }

    UnderTrialResult {
        seed,
        floor: max_reached.max(start.saturating_sub(1)),
        wipe: false,
        steps: total_steps,
        lost: None,
        error: None,
        hp_trace,
    }
}

/// Reach-floor probe for search screening — same RNG path as full `simulate`
/// (`floor >= probe`), so screening stays accurate vs the oracle.
pub fn run_under_floor_trial(
    fight: &FightSpec,
    team_inputs: &[MonInput],
    probe_floor: i32,
    seed: i32,
    data: &GameData,
) -> TrialResult {
    let probe = probe_floor.max(1);
    let r = run_under_trial(fight, team_inputs, seed, data);
    if let Some(err) = r.error {
        return TrialResult {
            seed,
            win: false,
            prog: 0.0,
            steps: r.steps,
            xp: None,
            error: Some(err),
            trace: Vec::new(),
        };
    }
    let win = r.floor >= probe;
    let prog = if win {
        1.0
    } else {
        ((r.floor as f64) / (probe as f64)).clamp(0.0, 1.0)
    };
    TrialResult {
        seed,
        win,
        prog,
        steps: r.steps,
        xp: None,
        error: None,
        trace: Vec::new(),
    }
}

/// Expected geode counts for floors `[start, end]` (walls + guards), with loot bonus.
pub fn expected_geodes(start: i32, end: i32, start_floor: i32, data: &GameData) -> [f64; 5] {
    let cfg = &data.under;
    let bonus = cfg.start_bonus.get(&start_floor).copied().unwrap_or(1.0) * cfg.loot_mult;
    let mut out = [0.0; 5];
    if end < start {
        return out;
    }
    for floor in start..=end {
        let band = cfg.band_of(floor);
        let (wall_geo, wall_sum) = cfg.geode_weights(band, false);
        let (guard_geo, guard_sum) = cfg.geode_weights(band, true);
        if wall_sum > 0.0 {
            for t in 0..5 {
                out[t] += bonus * (cfg.wall_rolls as f64) * (wall_geo[t] / wall_sum);
            }
        }
        if cfg.guard_every > 0 && floor % cfg.guard_every == 0 && guard_sum > 0.0 {
            for t in 0..5 {
                out[t] += bonus * (cfg.guard_rolls as f64) * (guard_geo[t] / guard_sum);
            }
        }
    }
    out
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnderDepthSummary {
    pub runs: usize,
    pub mean_floor: f64,
    pub p50: i32,
    pub min_floor: i32,
    pub max_floor: i32,
    pub reach_150: f64,
    pub reach_200: f64,
    pub geode_legend: f64,
    pub geode_supreme: f64,
    pub trials: Vec<UnderTrialResult>,
}

pub fn summarize_under_depth(
    trials: Vec<UnderTrialResult>,
    start_floor: i32,
    data: &GameData,
) -> UnderDepthSummary {
    let n = trials.len();
    if n == 0 {
        return UnderDepthSummary {
            runs: 0,
            mean_floor: 0.0,
            p50: 0,
            min_floor: 0,
            max_floor: 0,
            reach_150: 0.0,
            reach_200: 0.0,
            geode_legend: 0.0,
            geode_supreme: 0.0,
            trials,
        };
    }
    let mut floors: Vec<i32> = trials.iter().map(|t| t.floor).collect();
    floors.sort_unstable();
    let sum: i64 = floors.iter().map(|&f| f as i64).sum();
    let mean_floor = (sum as f64) / (n as f64);
    let reach = |th: i32| (floors.iter().filter(|&&f| f >= th).count() as f64) / (n as f64);

    let mut leg = 0.0;
    let mut sup = 0.0;
    for t in &trials {
        let g = expected_geodes(start_floor, t.floor.max(start_floor), start_floor, data);
        leg += g[3];
        sup += g[4];
    }
    leg /= n as f64;
    sup /= n as f64;

    UnderDepthSummary {
        runs: n,
        mean_floor,
        p50: floors[n / 2],
        min_floor: floors[0],
        max_floor: floors[n - 1],
        reach_150: reach(150),
        reach_200: reach(200),
        geode_legend: leg,
        geode_supreme: sup,
        trials,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnderRankTip {
    pub uid: String,
    pub id: i32,
    pub from_rank: u8,
    pub to_rank: u8,
    pub mean_floor: f64,
    pub delta_floor: f64,
    pub geode_legend: f64,
    pub geode_supreme: f64,
}
