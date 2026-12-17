//! Team search engine (`recommend`, `search_box`, `search_target`, `candy`)
//! supporting `parity` (60), `fast` (200), and `deep` (1000 + Beam + 2-swap).
//!
//! Strictly obeys `.cursor/rules/accuracy-invariant.mdc`:
//! - Uses the exact `battle.rs` / `modes.rs` trial runner with fixed `pcwr|<key>|<seed>` streams.
//! - Keeps `beats` / `score = wins + 0.5 * prog`, box dedup `(id, rank, shiny, taste)`,
//!   and target-lane owned-first + 80/120 upgrade reserve + hypo fill invariants.

use crate::battle::{run_trial, FightSpec, MonInput, TrialResult};
use crate::data::{GameData, MoveCat};
use crate::modes::{
    run_candy_floor_trial, run_candy_trial, summarize_candy_depth, wb_evaluate, CandyDepthSummary,
    WbShieldResult,
};
use crate::stats::{choose_move, max_hp, stats_of, Mon, StatContext};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

// ───────────────────────────────────────────────────────────────────────────
// Tier presets & scoring invariants
// ───────────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchTier {
    Parity,
    Fast,
    Deep,
}

impl Default for SearchTier {
    fn default() -> Self {
        Self::Fast
    }
}

#[derive(Clone, Copy, Debug)]
pub struct TierConfig {
    pub screen: usize,
    pub confirm: usize,
    pub final_runs: usize,
    pub swap_rounds: usize,
    pub swap_cands: usize,
    pub beam_width: usize,
    pub two_swap: bool,
}

impl SearchTier {
    pub fn config(self) -> TierConfig {
        match self {
            // Exact baseline parity with extension (12 / 36 / 60)
            Self::Parity => TierConfig {
                screen: 12,
                confirm: 36,
                final_runs: 60,
                swap_rounds: 8,
                swap_cands: 24,
                beam_width: 1,
                two_swap: false,
            },
            // Fast tier: 24 / 48 / 200 final runs, 1-swap hill climbing
            Self::Fast => TierConfig {
                screen: 24,
                confirm: 48,
                final_runs: 200,
                swap_rounds: 8,
                swap_cands: 24,
                beam_width: 1,
                two_swap: false,
            },
            // Deep tier: 48 / 120 / 1000 final runs + Beam + 2-swap
            Self::Deep => TierConfig {
                screen: 48,
                confirm: 120,
                final_runs: 1000,
                swap_rounds: 10,
                swap_cands: 32,
                beam_width: 3,
                two_swap: true,
            },
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct EvalStats {
    pub n: usize,
    pub wins: usize,
    pub rate: f64,
    pub prog: f64,
    pub score: f64,
    pub steps_avg: f64,
    pub errors: usize,
}

impl EvalStats {
    pub fn from_trials(trials: &[TrialResult]) -> Self {
        let n = trials.len();
        if n == 0 {
            return Self::default();
        }
        let mut wins = 0usize;
        let mut prog_sum = 0.0;
        let mut steps_sum = 0i64;
        let mut errors = 0usize;
        for t in trials {
            if t.error.is_some() {
                errors += 1;
            }
            if t.win {
                wins += 1;
            }
            prog_sum += t.prog;
            steps_sum += t.steps as i64;
        }
        let nf = n as f64;
        Self {
            n,
            wins,
            rate: (wins as f64) / nf,
            prog: prog_sum / nf,
            score: (wins as f64) + 0.5 * prog_sum,
            steps_avg: (steps_sum as f64) / nf,
            errors,
        }
    }
}

/// Exact `beats(a, b)` comparison from `sim.js`: higher win rate, tie-break by avg progress.
#[inline]
pub fn beats(a: &EvalStats, b: &EvalStats) -> bool {
    const EPS: f64 = 1e-9;
    if (a.rate - b.rate).abs() > EPS {
        return a.rate > b.rate;
    }
    a.prog > b.prog + EPS
}

pub fn eval_team_seeds(
    fight: &FightSpec,
    team: &[MonInput],
    seed_start: i32,
    count: usize,
    data: &GameData,
) -> (EvalStats, Vec<TrialResult>) {
    let mut trials = Vec::with_capacity(count);
    for i in 0..count {
        let seed = seed_start + (i as i32);
        trials.push(run_trial(fight, team, seed, data, false));
    }
    let stats = EvalStats::from_trials(&trials);
    (stats, trials)
}

pub fn eval_team_summary(
    fight: &FightSpec,
    team: &[MonInput],
    seed_start: i32,
    count: usize,
    data: &GameData,
) -> EvalStats {
    if count == 0 {
        return EvalStats::default();
    }
    let mut wins = 0usize;
    let mut prog_sum = 0.0;
    let mut steps_sum = 0i64;
    let mut errors = 0usize;
    for i in 0..count {
        let r = run_trial(fight, team, seed_start + (i as i32), data, false);
        if r.error.is_some() {
            errors += 1;
        }
        if r.win {
            wins += 1;
        }
        prog_sum += r.prog;
        steps_sum += r.steps as i64;
    }
    let nf = count as f64;
    EvalStats {
        n: count,
        wins,
        rate: (wins as f64) / nf,
        prog: prog_sum / nf,
        score: (wins as f64) + 0.5 * prog_sum,
        steps_avg: (steps_sum as f64) / nf,
        errors,
    }
}

// ───────────────────────────────────────────────────────────────────────────
// Team Eligibility & Pool Metadata (`extension/src/team.js`)
// ───────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PoolEntry {
    #[serde(flatten)]
    pub mon: MonInput,
    /// Original box uid (if hypothetical upgrade of an owned box mon, cannot share team with it)
    #[serde(default)]
    pub source_uid: Option<String>,
    /// True if currently out on expedition (`away`)
    #[serde(default)]
    pub away: bool,
    /// Tag for target-mode gaps: `"owned"`, `"upgrade"`, `"mega"`, `"rank"`, `"catch"`
    #[serde(default)]
    pub tag: Option<String>,
    /// Precomputed heuristic matchup score
    #[serde(default)]
    pub heuristic: f64,
}

/// Exact `(id, shiny)` ban key for recommend pools — never expands to base species.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct ExcludeKey {
    pub id: i32,
    #[serde(default)]
    pub shiny: bool,
}

/// Merge precise `exclude` keys with legacy `exclude_ids` (each id bans both shiny variants, no base expand).
pub fn normalize_exclude(exclude: &[ExcludeKey], exclude_ids: &[i32]) -> HashSet<(i32, bool)> {
    let mut set = HashSet::new();
    for e in exclude {
        if e.id > 0 {
            set.insert((e.id, e.shiny));
        }
    }
    for &id in exclude_ids {
        if id > 0 {
            set.insert((id, false));
            set.insert((id, true));
        }
    }
    set
}

#[inline]
pub fn is_elite_rules(fight: &FightSpec) -> bool {
    matches!(fight.kind.as_str(), "league" | "elite" | "legmega")
}

#[inline]
pub fn team_size_for(fight: &FightSpec, data: &GameData) -> usize {
    if fight.kind == "raid" {
        data.cfg.raid_mine
    } else if fight.kind == "candy" {
        data.cfg.candy_team
    } else {
        data.cfg.team_size
    }
}

pub fn rank_cap_for(fight: &FightSpec, data: &GameData) -> u8 {
    match fight.kind.as_str() {
        "elite" | "league" if fight.tier > 0 => fight.tier.min(data.cfg.rank_max),
        _ => data.cfg.rank_max,
    }
}

fn source_key(e: &PoolEntry) -> &str {
    e.source_uid.as_deref().unwrap_or(e.mon.uid.as_str())
}

/// Check if `cand` can legally be added to `team` under fight rules.
pub fn fits_team(fight: &FightSpec, team: &[PoolEntry], cand: &PoolEntry, data: &GameData) -> bool {
    let elite = is_elite_rules(fight);
    let cand_p = match data.poke(cand.mon.id) {
        Some(p) => p,
        None => return false,
    };
    let cand_src = source_key(cand);
    let mut legends = if cand_p.is_legend { 1usize } else { 0 };

    for m in team {
        if m.mon.uid == cand.mon.uid || source_key(m) == cand_src {
            return false;
        }
        if data.team_apart(m.mon.id, cand.mon.id) {
            return false;
        }
        if let Some(mp) = data.poke(m.mon.id) {
            if elite {
                if mp.species_id == cand_p.species_id {
                    return false;
                }
                if mp.is_legend {
                    legends += 1;
                }
            } else if mp.being_id == cand_p.being_id {
                return false;
            }
        }
    }

    if elite && legends > data.cfg.elite_legends {
        return false;
    }
    true
}

/// Check if `team` (as a whole) is legal under fight rules.
pub fn is_valid_team(fight: &FightSpec, team: &[PoolEntry], data: &GameData) -> bool {
    let mut built = Vec::with_capacity(team.len());
    for m in team {
        if !fits_team(fight, &built, m, data) {
            return false;
        }
        built.push(m.clone());
    }
    true
}

/// Region eligibility check matching `Game.canFight` / `extension/src/team.js:eligible`.
pub fn can_enter_fight(fight: &FightSpec, mon_id: i32, data: &GameData) -> bool {
    let Some(p) = data.poke(mon_id) else {
        return false;
    };
    if p.is_art {
        return false;
    }
    // Open-everywhere modes
    if matches!(
        fight.kind.as_str(),
        "raid" | "wb" | "candy" | "legmega" | "mega" | "elite" | "league"
    ) {
        return true;
    }
    // Story gym / regional legend zone: check region compatibility if specified
    if fight.reg.is_empty() {
        return true;
    }
    let Some(&ridx) = data.region_by_key.get(&fight.reg) else {
        return true;
    };
    let reg = &data.regions[ridx];
    if reg.open {
        return true;
    }
    if let Some(ref pr) = p.region {
        if pr == &fight.reg {
            return true;
        }
    }
    if let Some((lo, hi)) = reg.dex {
        let base = p.base_id;
        return base >= lo && base <= hi;
    }
    true
}

// ───────────────────────────────────────────────────────────────────────────
// Heuristic Matchup Scoring (fast pre-ranking of candidates)
// ───────────────────────────────────────────────────────────────────────────

/// Extract representative enemy mons for fast heuristic candidate scoring.
fn sample_foes_for_heuristic(fight: &FightSpec, data: &GameData) -> Vec<Mon> {
    let mut foes = Vec::new();
    match fight.kind.as_str() {
        "zone" | "elite" | "legmega" => {
            let fid = if fight.foe > 0 { fight.foe } else { fight.id };
            let mut e = Mon::new_foe("h0".to_string(), fid, data.cfg.max_level, false);
            e.rank = fight.tier;
            foes.push(e);
        }
        "mega" => {
            let fid = fight
                .mch
                .as_ref()
                .and_then(|k| data.mega_chapters.get(k))
                .map(|m| m.foe_id)
                .unwrap_or(if fight.foe > 0 { fight.foe } else { fight.id });
            foes.push(Mon::new_foe("h0".to_string(), fid, data.cfg.max_level, false));
        }
        "wb" | "raid" => {
            let fid = fight
                .raid_boss
                .unwrap_or(if fight.foe > 0 { fight.foe } else { fight.id });
            foes.push(Mon::new_foe("h0".to_string(), fid, data.cfg.max_level, true));
        }
        "gym" | "league" => {
            if let Some(&ridx) = data.region_by_key.get(&fight.reg) {
                let chs = &data.regions[ridx].league_chapters;
                let pick_chs: Vec<i32> = if fight.kind == "gym" && fight.ch > 0 {
                    vec![fight.ch]
                } else {
                    chs.clone()
                };
                for ch in pick_chs {
                    if let Some(lc) = data.league_chapters.get(&ch) {
                        if let Some(ref g) = lc.gym_day {
                            for &(id, lv) in g.team.iter().take(3) {
                                let eff_lv = if fight.kind == "league" {
                                    data.cfg.max_level
                                } else {
                                    lv
                                };
                                foes.push(Mon::new_foe(format!("h{}", foes.len()), id, eff_lv, false));
                            }
                        }
                    }
                }
            }
        }
        "candy" => {
            let ctype = fight.candy_type.as_deref().unwrap_or("normal");
            let dex_max = fight.candy_dex_max.unwrap_or(493);
            let pool = crate::modes::candy_pool(ctype, dex_max, data);
            for &id in pool.iter().take(6) {
                foes.push(Mon::new_foe(format!("h{}", foes.len()), id, 95, false));
            }
        }
        _ => {}
    }
    foes
}

/// Fast individual matchup score for candidate ranking & initial seed selection.
pub fn score_candidate(
    fight: &FightSpec,
    mon: &MonInput,
    foes: &[Mon],
    data: &GameData,
) -> f64 {
    let ctx = StatContext {
        zone_level_cap: None,
        elite_tier_cap: if is_elite_rules(fight) { fight.tier } else { 0 },
        shiny_bonus_by_region: fight.shiny_bonuses.clone(),
        ally_shiny_bonus_override: None,
        use_hp_boost: true,
    };
    let ally = mon.to_mon(data);
    let ast = stats_of(&ally, false, &ctx, data);
    let ahp = max_hp(&ally, &ctx, data) as f64;
    let base_stat_score =
        ahp * 0.45 + (ast.atk.max(ast.spa) as f64) * 1.15 + ((ast.def + ast.spd) as f64) * 0.35 + (ast.spe as f64) * 0.45;

    if foes.is_empty() {
        return base_stat_score;
    }

    let ally_p = data.poke(ally.id);
    let mut off_sum = 0.0;
    let mut def_sum = 0.0;
    for foe in foes {
        let foe_p = data.poke(foe.id);
        let fref = [foe];
        let mv = choose_move(&ally, &fref, fight.weather.as_deref(), fight.is_night, &ctx, data);
        let fst = stats_of(foe, false, &ctx, data);
        let (atk, def) = if mv.cat == MoveCat::Spec {
            (ast.spa as f64, (fst.spd as f64).max(1.0))
        } else {
            (ast.atk as f64, (fst.def as f64).max(1.0))
        };
        let eff = if mv.typeless {
            1.0
        } else {
            foe_p.map_or(1.0, |fp| {
                data.type_eff(mv.ty, &fp.types[..fp.type_count as usize], false)
            })
        };
        let stab = if !mv.typeless && ally_p.map_or(false, |ap| ap.has_type(mv.ty)) {
            1.5
        } else {
            1.0
        };
        let off = mv.power * stab * eff * (mv.acc / 100.0).clamp(0.5, 1.0) * (atk / def).sqrt();
        off_sum += off;

        let aref = [&ally];
        let fmv = choose_move(foe, &aref, fight.weather.as_deref(), fight.is_night, &ctx, data);
        let (fatk, adef) = if fmv.cat == MoveCat::Spec {
            (fst.spa as f64, (ast.spd as f64).max(1.0))
        } else {
            (fst.atk as f64, (ast.def as f64).max(1.0))
        };
        let feff = if fmv.typeless {
            1.0
        } else {
            ally_p.map_or(1.0, |ap| {
                data.type_eff(fmv.ty, &ap.types[..ap.type_count as usize], false)
            })
        };
        let fstab = if !fmv.typeless && foe_p.map_or(false, |fp| fp.has_type(fmv.ty)) {
            1.5
        } else {
            1.0
        };
        let incoming = (fmv.power * fstab * feff * (fatk / adef).sqrt()).max(1.0);
        def_sum += ahp / incoming;
    }

    let nf = foes.len() as f64;
    (off_sum / nf) * 1.35 + (def_sum / nf) * 35.0 + base_stat_score * 0.15
}

// ───────────────────────────────────────────────────────────────────────────
// Seed Team Generation & Core Search (1-swap + Deep Beam / 2-swap / Order)
// ───────────────────────────────────────────────────────────────────────────

/// Build up to 6 diverse legal seed teams from a heuristic-ranked pool.
pub fn build_seed_teams(
    fight: &FightSpec,
    pool: &[PoolEntry],
    data: &GameData,
) -> Vec<Vec<PoolEntry>> {
    let slots = team_size_for(fight, data);
    if pool.is_empty() || slots == 0 {
        return Vec::new();
    }

    let mut seeds: Vec<Vec<PoolEntry>> = Vec::new();
    let mut seen_sigs: HashSet<String> = HashSet::new();

    let sig_of = |t: &[PoolEntry]| -> String {
        let mut uids: Vec<&str> = t.iter().map(|m| m.mon.uid.as_str()).collect();
        uids.sort_unstable();
        uids.join(",")
    };

    let mut push_if_new = |t: Vec<PoolEntry>| {
        if t.is_empty() {
            return;
        }
        let s = sig_of(&t);
        if seen_sigs.insert(s) {
            seeds.push(t);
        }
    };

    // Seed 0: Pure top-N by heuristic
    let fill_greedy = |order: &[usize]| -> Vec<PoolEntry> {
        let mut t = Vec::with_capacity(slots);
        for &idx in order {
            if t.len() >= slots {
                break;
            }
            if fits_team(fight, &t, &pool[idx], data) {
                t.push(pool[idx].clone());
            }
        }
        t
    };

    let by_score: Vec<usize> = (0..pool.len()).collect();
    push_if_new(fill_greedy(&by_score));

    // Seed 1: Type-diverse top-N (prefer covering distinct primary types)
    {
        let mut t = Vec::with_capacity(slots);
        let mut used_types: HashSet<u8> = HashSet::new();
        for e in pool {
            if t.len() >= slots {
                break;
            }
            let ty = data.poke(e.mon.id).map(|p| p.types[0]).unwrap_or(0);
            if !used_types.contains(&ty) && fits_team(fight, &t, e, data) {
                used_types.insert(ty);
                t.push(e.clone());
            }
        }
        for e in pool {
            if t.len() >= slots {
                break;
            }
            if fits_team(fight, &t, e, data) {
                t.push(e.clone());
            }
        }
        push_if_new(t);
    }

    // Seed 2: Non-legend core first (useful for elite rules where legend slot is contested)
    if is_elite_rules(fight) {
        let mut leg_idxs: Vec<usize> = Vec::new();
        let mut non_leg_idxs: Vec<usize> = Vec::new();
        for (i, e) in pool.iter().enumerate() {
            if data.poke(e.mon.id).map_or(false, |p| p.is_legend) {
                leg_idxs.push(i);
            } else {
                non_leg_idxs.push(i);
            }
        }
        // Try 2nd & 3rd best legend as anchor
        for &li in leg_idxs.iter().skip(1).take(2) {
            let mut order = Vec::with_capacity(pool.len());
            order.push(li);
            order.extend_from_slice(&non_leg_idxs);
            push_if_new(fill_greedy(&order));
        }
        // Pure non-legend seed
        push_if_new(fill_greedy(&non_leg_idxs));
    }

    // Seed 3: Bulk/survivability-biased order (high HP * Def/SpD)
    {
        let mut by_bulk: Vec<usize> = (0..pool.len().min(80)).collect();
        by_bulk.sort_by(|&a, &b| {
            let bulk = |idx: usize| -> f64 {
                let p = data.poke(pool[idx].mon.id);
                p.map(|x| {
                    let b = (x.stats.hp as f64) * ((x.stats.def + x.stats.spd) as f64) * 0.001;
                    pool[idx].heuristic * 0.65 + b
                })
                .unwrap_or(pool[idx].heuristic)
            };
            bulk(b).partial_cmp(&bulk(a)).unwrap_or(std::cmp::Ordering::Equal)
        });
        push_if_new(fill_greedy(&by_bulk));
    }

    // Seed 4: Skip top-2 anchor diversity seed
    if pool.len() > slots + 2 {
        let mut shifted: Vec<usize> = (2..pool.len()).collect();
        shifted.push(0);
        shifted.push(1);
        push_if_new(fill_greedy(&shifted));
    }

    seeds
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SearchOutcome {
    pub team: Vec<PoolEntry>,
    pub stats: EvalStats,
    pub trials: Vec<TrialResult>,
    pub total_runs: usize,
    pub rounds: usize,
}

fn team_mon_inputs(team: &[PoolEntry]) -> Vec<MonInput> {
    team.iter().map(|e| e.mon.clone()).collect()
}

fn team_sig_unordered(team: &[PoolEntry]) -> String {
    let mut uids: Vec<&str> = team.iter().map(|e| e.mon.uid.as_str()).collect();
    uids.sort_unstable();
    uids.join(",")
}

/// Core pool-to-team optimizer supporting `parity`, `fast`, and `deep` (Beam + 2-swap + order).
pub fn search_from_pool(
    fight: &FightSpec,
    pool: &[PoolEntry],
    tier: SearchTier,
    data: &GameData,
) -> Option<SearchOutcome> {
    let cfg = tier.config();
    let seeds = build_seed_teams(fight, pool, data);
    if seeds.is_empty() {
        return None;
    }

    let mut total_runs = 0usize;
    let mut screen_cache: HashMap<String, EvalStats> = HashMap::new();

    // 1. Screen all initial seed teams
    let mut scored_seeds: Vec<(Vec<PoolEntry>, EvalStats)> = Vec::with_capacity(seeds.len());
    for s in seeds {
        let mon_in = team_mon_inputs(&s);
        let st = eval_team_summary(fight, &mon_in, 0, cfg.screen, data);
        total_runs += cfg.screen;
        screen_cache.insert(team_sig_unordered(&s), st.clone());
        scored_seeds.push((s, st));
    }
    scored_seeds.sort_by(|a, b| {
        if beats(&a.1, &b.1) {
            std::cmp::Ordering::Less
        } else if beats(&b.1, &a.1) {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    });

    // Confirm top seeds into initial beam
    let mut beam: Vec<(Vec<PoolEntry>, EvalStats)> = Vec::new();
    for (s, _) in scored_seeds.into_iter().take(cfg.beam_width.max(2)) {
        let mon_in = team_mon_inputs(&s);
        let st = eval_team_summary(fight, &mon_in, 100, cfg.confirm, data);
        total_runs += cfg.confirm;
        beam.push((s, st));
    }
    beam.sort_by(|a, b| {
        if beats(&a.1, &b.1) {
            std::cmp::Ordering::Less
        } else if beats(&b.1, &a.1) {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    });
    beam.truncate(cfg.beam_width);

    // 2. Iterative 1-swap hill climbing (with Beam width 1 for Fast/Parity, 3 for Deep)
    let cand_limit = pool.len().min(cfg.swap_cands);
    let mut rounds_done = 0usize;

    for round in 0..cfg.swap_rounds {
        rounds_done = round + 1;
        // Early stop if top team already wins 100% on confirm seeds
        if beam[0].1.wins == beam[0].1.n && beam[0].1.n > 0 {
            break;
        }

        let mut next_screened: Vec<(Vec<PoolEntry>, EvalStats)> = Vec::new();
        let mut seen_this_round: HashSet<String> = HashSet::new();

        for (base_team, _) in &beam {
            seen_this_round.insert(team_sig_unordered(base_team));
            for slot in 0..base_team.len() {
                let mut without = base_team.clone();
                without.remove(slot);
                for cand in pool.iter().take(cand_limit) {
                    if !fits_team(fight, &without, cand, data) {
                        continue;
                    }
                    let mut trial_team = without.clone();
                    trial_team.insert(slot, cand.clone());
                    let sig = team_sig_unordered(&trial_team);
                    if !seen_this_round.insert(sig.clone()) {
                        continue;
                    }
                    let st = if let Some(cached) = screen_cache.get(&sig) {
                        cached.clone()
                    } else {
                        let mon_in = team_mon_inputs(&trial_team);
                        let s = eval_team_summary(fight, &mon_in, 0, cfg.screen, data);
                        total_runs += cfg.screen;
                        screen_cache.insert(sig, s.clone());
                        s
                    };
                    next_screened.push((trial_team, st));
                }
            }
        }

        if next_screened.is_empty() {
            break;
        }

        next_screened.sort_by(|a, b| {
            if beats(&a.1, &b.1) {
                std::cmp::Ordering::Less
            } else if beats(&b.1, &a.1) {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        });

        let confirm_top = (cfg.beam_width * 3).max(4);
        let mut improved = false;
        let prev_best = beam[0].1.clone();
        let mut pool_beam = beam.clone();

        for (cand_team, _) in next_screened.into_iter().take(confirm_top) {
            let mon_in = team_mon_inputs(&cand_team);
            let st = eval_team_summary(fight, &mon_in, 100, cfg.confirm, data);
            total_runs += cfg.confirm;
            if beats(&st, &prev_best) {
                improved = true;
            }
            pool_beam.push((cand_team, st));
        }

        pool_beam.sort_by(|a, b| {
            if beats(&a.1, &b.1) {
                std::cmp::Ordering::Less
            } else if beats(&b.1, &a.1) {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        });

        // Deduplicate beam
        let mut dedup_beam = Vec::with_capacity(cfg.beam_width);
        let mut beam_sigs = HashSet::new();
        for item in pool_beam {
            if beam_sigs.insert(team_sig_unordered(&item.0)) {
                dedup_beam.push(item);
                if dedup_beam.len() >= cfg.beam_width {
                    break;
                }
            }
        }
        beam = dedup_beam;

        if !improved {
            break;
        }
    }

    // 3. Deep-tier 2-swap local-optimum escape (if not yet 100% confirm win rate)
    if cfg.two_swap && beam[0].1.wins < beam[0].1.n && beam[0].0.len() >= 2 {
        let base_team = beam[0].0.clone();
        let two_cands = pool.len().min(14);
        let mut two_screened: Vec<(Vec<PoolEntry>, EvalStats)> = Vec::new();
        let mut seen_two: HashSet<String> = HashSet::new();
        seen_two.insert(team_sig_unordered(&base_team));

        for s1 in 0..base_team.len() {
            for s2 in (s1 + 1)..base_team.len() {
                let mut base_rem = Vec::with_capacity(base_team.len() - 2);
                for (i, m) in base_team.iter().enumerate() {
                    if i != s1 && i != s2 {
                        base_rem.push(m.clone());
                    }
                }
                for i in 0..two_cands {
                    let c1 = &pool[i];
                    if !fits_team(fight, &base_rem, c1, data) {
                        continue;
                    }
                    let mut with1 = base_rem.clone();
                    with1.push(c1.clone());
                    for j in (i + 1)..two_cands {
                        let c2 = &pool[j];
                        if !fits_team(fight, &with1, c2, data) {
                            continue;
                        }
                        let mut cand_team = with1.clone();
                        cand_team.push(c2.clone());
                        let sig = team_sig_unordered(&cand_team);
                        if !seen_two.insert(sig.clone()) {
                            continue;
                        }
                        let st = if let Some(cached) = screen_cache.get(&sig) {
                            cached.clone()
                        } else {
                            let mon_in = team_mon_inputs(&cand_team);
                            let s = eval_team_summary(fight, &mon_in, 0, cfg.screen, data);
                            total_runs += cfg.screen;
                            screen_cache.insert(sig, s.clone());
                            s
                        };
                        two_screened.push((cand_team, st));
                    }
                }
            }
        }

        two_screened.sort_by(|a, b| {
            if beats(&a.1, &b.1) {
                std::cmp::Ordering::Less
            } else if beats(&b.1, &a.1) {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        });

        for (cand_team, _) in two_screened.into_iter().take(6) {
            let mon_in = team_mon_inputs(&cand_team);
            let st = eval_team_summary(fight, &mon_in, 100, cfg.confirm, data);
            total_runs += cfg.confirm;
            if beats(&st, &beam[0].1) {
                beam[0] = (cand_team, st);
            }
        }
    }

    // 4. Final evaluation on seeds `1000..(1000 + cfg.final_runs)`
    let best_team = beam[0].0.clone();
    let mon_in = team_mon_inputs(&best_team);
    let (final_stats, final_trials) = eval_team_seeds(fight, &mon_in, 1000, cfg.final_runs, data);
    total_runs += cfg.final_runs;

    Some(SearchOutcome {
        team: best_team,
        stats: final_stats,
        trials: final_trials,
        total_runs,
        rounds: rounds_done,
    })
}

// ───────────────────────────────────────────────────────────────────────────
// Mode 1: Full-Dex Recommend (`extension/src/recommend.js`)
// ───────────────────────────────────────────────────────────────────────────

/// Build full-dex Lv.100 hypothetical pool at a given rank, respecting exact `(id, shiny)` bans.
pub fn build_recommend_pool(
    fight: &FightSpec,
    rank: u8,
    exclude: &[ExcludeKey],
    data: &GameData,
) -> Vec<PoolEntry> {
    build_recommend_pool_ex(fight, rank, exclude, &[], data)
}

pub fn build_recommend_pool_ex(
    fight: &FightSpec,
    rank: u8,
    exclude: &[ExcludeKey],
    exclude_ids: &[i32],
    data: &GameData,
) -> Vec<PoolEntry> {
    let banned = normalize_exclude(exclude, exclude_ids);

    let foes = sample_foes_for_heuristic(fight, data);
    let max_lv = data.cfg.max_level;
    let mut pool: Vec<PoolEntry> = Vec::new();

    for p in &data.pokemon {
        if p.is_art {
            continue;
        }
        if !can_enter_fight(fight, p.id, data) {
            continue;
        }
        // Normal (or normal Mega) at Lv.100, given rank
        if !banned.contains(&(p.id, false)) {
            let mon = MonInput {
                uid: format!("rec:{}:r{}:n", p.id, rank),
                id: p.id,
                level: max_lv,
                xp: 0,
                rank,
                shiny: false,
                taste: None,
                ban: Vec::new(),
            };
            let h = score_candidate(fight, &mon, &foes, data);
            pool.push(PoolEntry {
                mon,
                source_uid: None,
                away: false,
                tag: Some("recommend".to_string()),
                heuristic: h,
            });
        }

        // Shiny variant (available in full-dex recommend for high ranks / Megas)
        if (p.is_mega || rank >= 3) && !banned.contains(&(p.id, true)) {
            let smon = MonInput {
                uid: format!("rec:{}:r{}:s", p.id, rank),
                id: p.id,
                level: max_lv,
                xp: 0,
                rank,
                shiny: true,
                taste: None,
                ban: Vec::new(),
            };
            let sh = score_candidate(fight, &smon, &foes, data);
            pool.push(PoolEntry {
                mon: smon,
                source_uid: None,
                away: false,
                tag: Some("recommend".to_string()),
                heuristic: sh,
            });
        }
    }

    pool.sort_by(|a, b| {
        b.heuristic
            .partial_cmp(&a.heuristic)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.mon.id.cmp(&b.mon.id))
    });
    pool
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RankStepSummary {
    pub rank: u8,
    pub wins: usize,
    pub n: usize,
    pub rate: f64,
    pub prog: f64,
    pub total_runs: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecommendResult {
    pub rank: u8,
    pub stable: bool,
    pub team: Vec<PoolEntry>,
    pub stats: EvalStats,
    pub trials: Vec<TrialResult>,
    pub ladder: Vec<RankStepSummary>,
    pub total_runs: usize,
}

/// Full-dex recommend ladder (`rank = 0..=cap`): stops at lowest rank achieving 100% win.
pub fn search_recommend(
    fight: &FightSpec,
    tier: SearchTier,
    exclude: &[ExcludeKey],
    rank_override: Option<u8>,
    data: &GameData,
) -> Option<RecommendResult> {
    search_recommend_ex(fight, tier, exclude, &[], rank_override, data)
}

pub fn search_recommend_ex(
    fight: &FightSpec,
    tier: SearchTier,
    exclude: &[ExcludeKey],
    exclude_ids: &[i32],
    rank_override: Option<u8>,
    data: &GameData,
) -> Option<RecommendResult> {
    let cap = rank_cap_for(fight, data);
    let ranks: Vec<u8> = match rank_override {
        Some(r) => vec![r.min(cap)],
        None => (0..=cap).collect(),
    };

    let mut ladder = Vec::new();
    let mut best: Option<(u8, SearchOutcome)> = None;
    let mut grand_total_runs = 0usize;

    for r in ranks {
        let pool = build_recommend_pool_ex(fight, r, exclude, exclude_ids, data);
        if pool.is_empty() {
            continue;
        }
        let Some(out) = search_from_pool(fight, &pool, tier, data) else {
            continue;
        };
        grand_total_runs += out.total_runs;
        ladder.push(RankStepSummary {
            rank: r,
            wins: out.stats.wins,
            n: out.stats.n,
            rate: out.stats.rate,
            prog: out.stats.prog,
            total_runs: out.total_runs,
        });

        let is_stable = out.stats.n > 0 && out.stats.wins == out.stats.n;
        let is_better = match &best {
            None => true,
            Some((_, prev)) => beats(&out.stats, &prev.stats),
        };
        if is_better {
            best = Some((r, out));
        }
        if is_stable {
            break;
        }
    }

    let (rank, out) = best?;
    let stable = out.stats.n > 0 && out.stats.wins == out.stats.n;
    Some(RecommendResult {
        rank,
        stable,
        team: out.team,
        stats: out.stats,
        trials: out.trials,
        ladder,
        total_runs: grand_total_runs,
    })
}

// ───────────────────────────────────────────────────────────────────────────
// Mode 2: Box Search (`extension/src/sim.js` — dual-track available/owned)
// ───────────────────────────────────────────────────────────────────────────

/// Deduplicate box pool by `(id, rank, shiny, taste)` keeping highest level (accuracy invariant!).
pub fn build_box_pool(
    fight: &FightSpec,
    box_mons: &[PoolEntry],
    include_away: bool,
    force_max_level: bool,
    data: &GameData,
) -> Vec<PoolEntry> {
    let foes = sample_foes_for_heuristic(fight, data);
    let max_lv = data.cfg.max_level;
    let mut best_by_key: HashMap<String, PoolEntry> = HashMap::new();

    for entry in box_mons {
        if !include_away && entry.away {
            continue;
        }
        if !can_enter_fight(fight, entry.mon.id, data) {
            continue;
        }
        let mut e = entry.clone();
        if force_max_level {
            e.mon.level = max_lv;
        }
        let taste_key = match &e.mon.taste {
            Some(t) => format!("{}:{:?}", t.h, t.up),
            None => String::new(),
        };
        let key = format!("{}|{}|{}|{}", e.mon.id, e.mon.rank, e.mon.shiny as u8, taste_key);
        let replace = match best_by_key.get(&key) {
            None => true,
            Some(prev) => e.mon.level > prev.mon.level,
        };
        if replace {
            e.heuristic = score_candidate(fight, &e.mon, &foes, data);
            best_by_key.insert(key, e);
        }
    }

    let mut pool: Vec<PoolEntry> = best_by_key.into_values().collect();
    pool.sort_by(|a, b| {
        b.heuristic
            .partial_cmp(&a.heuristic)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.mon.uid.cmp(&b.mon.uid))
    });
    pool
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BoxSearchResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub now: Option<SearchOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available: Option<SearchOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owned: Option<SearchOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wb_shield: Option<WbShieldResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candy_depth: Option<CandyDepthSummary>,
    pub total_runs: usize,
}

/// Box dual-track search (`available` + `owned` + `now` floor check), dispatching `wb:shield` & `candy`.
pub fn search_box(
    fight: &FightSpec,
    box_mons: &[PoolEntry],
    current_team: &[PoolEntry],
    tier: SearchTier,
    force_max_level: bool,
    wb_used_uids: &[String],
    wb_left: usize,
    data: &GameData,
) -> BoxSearchResult {
    // WorldBoss Shield: deterministic multi-team planner
    if fight.kind == "wb" && fight.phase.as_deref() == Some("shield") {
        let boost = fight.wb_boost.unwrap_or(1.0);
        let pool_in: Vec<MonInput> = box_mons
            .iter()
            .filter(|e| !e.away)
            .map(|e| e.mon.clone())
            .collect();
        let res = wb_evaluate(&pool_in, wb_used_uids, wb_left.max(1), boost, data);
        return BoxSearchResult {
            now: None,
            available: None,
            owned: None,
            wb_shield: Some(res),
            candy_depth: None,
            total_runs: 0,
        };
    }

    // Candy Factory: screen on probe floor, then run 40-seed full depth evaluation
    if fight.kind == "candy" {
        let probe = fight.candy_start.unwrap_or(20).max(20);
        let probe = if probe % 5 == 0 { probe - 1 } else { probe };
        let pool = build_box_pool(fight, box_mons, false, true, data);
        let seeds = build_seed_teams(fight, &pool, data);
        let mut best_team: Vec<PoolEntry> = seeds.into_iter().next().unwrap_or_default();
        let mut total_runs = 0usize;

        // Probe-floor screen on initial team + 1-swap candidates
        let eval_probe = |t: &[PoolEntry], runs: &mut usize| -> f64 {
            let mi = team_mon_inputs(t);
            let mut sc = 0.0;
            for s in 0..8 {
                let r = run_candy_floor_trial(fight, &mi, probe, s, data);
                *runs += 1;
                sc += (if r.win { 1.0 } else { 0.0 }) + 0.5 * r.prog;
            }
            sc
        };

        if !best_team.is_empty() {
            let mut best_score = eval_probe(&best_team, &mut total_runs);
            let cand_limit = pool.len().min(16);
            for _ in 0..3 {
                let mut improved = false;
                for slot in 0..best_team.len() {
                    let mut without = best_team.clone();
                    without.remove(slot);
                    for cand in pool.iter().take(cand_limit) {
                        if !fits_team(fight, &without, cand, data) {
                            continue;
                        }
                        let mut trial = without.clone();
                        trial.insert(slot, cand.clone());
                        let sc = eval_probe(&trial, &mut total_runs);
                        if sc > best_score + 1e-9 {
                            best_score = sc;
                            best_team = trial;
                            improved = true;
                        }
                    }
                }
                if !improved {
                    break;
                }
            }
        }

        let mi = team_mon_inputs(&best_team);
        let depth_runs = match tier {
            SearchTier::Deep => 80,
            _ => 40,
        };
        let mut depth_trials = Vec::with_capacity(depth_runs);
        for s in 0..depth_runs {
            depth_trials.push(run_candy_trial(fight, &mi, 1000 + (s as i32), data));
            total_runs += 1;
        }
        let summary = summarize_candy_depth(depth_trials);
        return BoxSearchResult {
            now: None,
            available: Some(SearchOutcome {
                team: best_team,
                stats: EvalStats {
                    n: summary.runs,
                    wins: 0,
                    rate: summary.mean_floor,
                    prog: summary.p50 as f64,
                    score: summary.mean_floor,
                    steps_avg: 0.0,
                    errors: 0,
                },
                trials: Vec::new(),
                total_runs,
                rounds: 3,
            }),
            owned: None,
            wb_shield: None,
            candy_depth: Some(summary),
            total_runs,
        };
    }

    let cfg = tier.config();
    let mut total_runs = 0usize;

    // Evaluate current team if provided
    let now_out = if !current_team.is_empty() {
        let mut cur: Vec<PoolEntry> = current_team.to_vec();
        if force_max_level {
            for e in &mut cur {
                e.mon.level = data.cfg.max_level;
            }
        }
        let mi = team_mon_inputs(&cur);
        let (stats, trials) = eval_team_seeds(fight, &mi, 1000, cfg.final_runs, data);
        total_runs += cfg.final_runs;
        Some(SearchOutcome {
            team: cur,
            stats,
            trials,
            total_runs: cfg.final_runs,
            rounds: 0,
        })
    } else {
        None
    };

    // Track A: available (home box only)
    let avail_pool = build_box_pool(fight, box_mons, false, force_max_level, data);
    let mut avail_out = search_from_pool(fight, &avail_pool, tier, data);
    if let Some(ref o) = avail_out {
        total_runs += o.total_runs;
    }
    // Floor check: never return worse than `now` if `now` is eligible
    if let (Some(ref n), Some(ref a)) = (&now_out, &avail_out) {
        if beats(&n.stats, &a.stats) && is_valid_team(fight, &n.team, data) {
            avail_out = Some(n.clone());
        }
    }

    // Track B: owned (including `away` mons), only if there are any away mons
    let has_away = box_mons.iter().any(|e| e.away);
    let mut owned_out = if has_away {
        let owned_pool = build_box_pool(fight, box_mons, true, force_max_level, data);
        let mut out = search_from_pool(fight, &owned_pool, tier, data);
        if let Some(ref o) = out {
            total_runs += o.total_runs;
        }
        if let (Some(ref a), Some(ref o)) = (&avail_out, &out) {
            if beats(&a.stats, &o.stats) {
                out = Some(a.clone());
            }
        }
        out
    } else {
        avail_out.clone()
    };

    if owned_out.is_none() {
        owned_out = now_out.clone();
    }

    BoxSearchResult {
        now: now_out,
        available: avail_out,
        owned: owned_out,
        wb_shield: None,
        candy_depth: None,
        total_runs,
    }
}

// ───────────────────────────────────────────────────────────────────────────
// Mode 3: Target 4-Lane Hypothetical Planner (`extension/src/target.js`)
// ───────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TargetLaneResult {
    pub lane: String,
    pub label: String,
    pub team: Vec<PoolEntry>,
    pub stats: EvalStats,
    pub trials: Vec<TrialResult>,
    pub gaps: Vec<String>,
    pub total_runs: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TargetResult {
    pub lanes: Vec<TargetLaneResult>,
    pub total_runs: usize,
}

struct LaneSpec {
    key: &'static str,
    label: &'static str,
    rank_cap: u8,
    max_stone_tier: u8,
    allow_new_legends: bool,
    allow_shiny_mega: bool,
    pool_cap: usize,
    upgrade_reserve: usize,
}

fn build_target_pool(
    fight: &FightSpec,
    box_mons: &[PoolEntry],
    spec: &LaneSpec,
    data: &GameData,
) -> Vec<PoolEntry> {
    let foes = sample_foes_for_heuristic(fight, data);
    let max_lv = data.cfg.max_level;
    let fight_rank_max = rank_cap_for(fight, data);
    // Lane rank_cap only caps hypothetical catch fill; owned upgrades always go to fight max
    // (matches extension target.js upgradeMons → UNDERGROUND.RANK_MAX every lane).
    let hypo_rank = spec.rank_cap.min(fight_rank_max);
    let owned_up_rank = fight_rank_max;

    let mut owned_species: HashSet<i32> = HashSet::new();
    for e in box_mons {
        owned_species.insert(e.mon.id);
        if let Some(p) = data.poke(e.mon.id) {
            owned_species.insert(p.base_id);
        }
    }

    // 1. Owned box specimens first (leveled to Lv.100, keeping real rank/shiny/taste)
    let mut owned_list: Vec<PoolEntry> = Vec::new();
    let mut upgrades_list: Vec<PoolEntry> = Vec::new();

    for e in box_mons {
        if !can_enter_fight(fight, e.mon.id, data) {
            continue;
        }
        let mut owned = e.clone();
        owned.mon.level = max_lv;
        owned.source_uid = Some(e.mon.uid.clone());
        owned.tag = Some("owned".to_string());
        owned.heuristic = score_candidate(fight, &owned.mon, &foes, data);
        owned_list.push(owned);

        // Hypothetical rank upgrade of owned mon (every lane → fight max rank)
        if owned_up_rank > e.mon.rank {
            let mut up = e.clone();
            up.mon.uid = format!("up:{}:r{}", e.mon.uid, owned_up_rank);
            up.mon.level = max_lv;
            up.mon.rank = owned_up_rank;
            up.source_uid = Some(e.mon.uid.clone());
            up.tag = Some(format!("rank:{}", owned_up_rank));
            up.heuristic = score_candidate(fight, &up.mon, &foes, data);
            upgrades_list.push(up);
        }

        // Hypothetical Mega upgrade of owned mon (preserves shiny via clone)
        let base_id = data.poke(e.mon.id).map(|p| p.base_id).unwrap_or(e.mon.id);
        if let Some(megas) = data.mega_by_base.get(&base_id) {
            for &mid in megas {
                let Some(mp) = data.poke(mid) else { continue };
                if mp.mega_stone_tier > spec.max_stone_tier {
                    continue;
                }
                if !can_enter_fight(fight, mid, data) {
                    continue;
                }
                let up_rank = e.mon.rank.max(owned_up_rank);
                let mut mup = e.clone();
                mup.mon.uid = format!("up:{}:mega{}:r{}", e.mon.uid, mid, up_rank);
                mup.mon.id = mid;
                mup.mon.level = max_lv;
                mup.mon.rank = up_rank;
                mup.source_uid = Some(e.mon.uid.clone());
                mup.tag = Some("mega".to_string());
                mup.heuristic = score_candidate(fight, &mup.mon, &foes, data);
                upgrades_list.push(mup);
            }
        }
    }

    owned_list.sort_by(|a, b| {
        b.heuristic
            .partial_cmp(&a.heuristic)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    upgrades_list.sort_by(|a, b| {
        b.heuristic
            .partial_cmp(&a.heuristic)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    // 2. Hypothetical full-dex fill for remaining pool slots
    let mut hypo_list: Vec<PoolEntry> = Vec::new();
    for p in &data.pokemon {
        if p.is_art || !can_enter_fight(fight, p.id, data) {
            continue;
        }
        if p.is_legend && !spec.allow_new_legends && !owned_species.contains(&p.base_id) {
            continue;
        }
        if p.is_mega && p.mega_stone_tier > spec.max_stone_tier {
            continue;
        }
        let mon = MonInput {
            uid: format!("hypo:{}:r{}:n", p.id, hypo_rank),
            id: p.id,
            level: max_lv,
            xp: 0,
            rank: hypo_rank,
            shiny: false,
            taste: None,
            ban: Vec::new(),
        };
        let h = score_candidate(fight, &mon, &foes, data);
        hypo_list.push(PoolEntry {
            mon,
            source_uid: None,
            away: false,
            tag: Some("catch".to_string()),
            heuristic: h,
        });
        if spec.allow_shiny_mega && p.is_mega {
            let smon = MonInput {
                uid: format!("hypo:{}:r{}:s", p.id, hypo_rank),
                id: p.id,
                level: max_lv,
                xp: 0,
                rank: hypo_rank,
                shiny: true,
                taste: None,
                ban: Vec::new(),
            };
            let sh = score_candidate(fight, &smon, &foes, data);
            hypo_list.push(PoolEntry {
                mon: smon,
                source_uid: None,
                away: false,
                tag: Some("catch_shiny_mega".to_string()),
                heuristic: sh,
            });
        }
    }
    hypo_list.sort_by(|a, b| {
        b.heuristic
            .partial_cmp(&a.heuristic)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    // Assemble pool respecting accuracy invariant: owned first -> upgrade reserve (80/120) -> hypo fill
    let mut pool: Vec<PoolEntry> = Vec::with_capacity(spec.pool_cap);
    let owned_cap = spec.pool_cap.saturating_sub(spec.upgrade_reserve);
    pool.extend(owned_list.into_iter().take(owned_cap));
    pool.extend(upgrades_list.into_iter().take(spec.upgrade_reserve));
    let rem = spec.pool_cap.saturating_sub(pool.len());
    pool.extend(hypo_list.into_iter().take(rem));

    pool.sort_by(|a, b| {
        b.heuristic
            .partial_cmp(&a.heuristic)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    pool
}

/// Target 4-lane hypothetical planner (`easy`, `mid`, `hard`, `ceiling`).
pub fn search_target(
    fight: &FightSpec,
    box_mons: &[PoolEntry],
    tier: SearchTier,
    data: &GameData,
) -> TargetResult {
    let rcap = rank_cap_for(fight, data);
    let lane_specs = [
        LaneSpec {
            key: "easy",
            label: "常规目标",
            rank_cap: 0,
            max_stone_tier: 1,
            allow_new_legends: false,
            allow_shiny_mega: false,
            pool_cap: 200,
            upgrade_reserve: 80,
        },
        LaneSpec {
            key: "mid",
            label: "进阶目标",
            rank_cap: 0,
            max_stone_tier: 2,
            allow_new_legends: false,
            allow_shiny_mega: false,
            pool_cap: 200,
            upgrade_reserve: 80,
        },
        LaneSpec {
            key: "hard",
            label: "高阶目标",
            rank_cap: 3.min(rcap),
            max_stone_tier: 3,
            allow_new_legends: false,
            allow_shiny_mega: false,
            pool_cap: 400,
            upgrade_reserve: 120,
        },
        LaneSpec {
            key: "ceiling",
            label: "极限顶配",
            rank_cap: rcap,
            max_stone_tier: 3,
            allow_new_legends: true,
            allow_shiny_mega: true,
            pool_cap: 400,
            upgrade_reserve: 120,
        },
    ];

    let mut lanes = Vec::new();
    let mut total_runs = 0usize;

    for spec in &lane_specs {
        let pool = build_target_pool(fight, box_mons, spec, data);
        if let Some(out) = search_from_pool(fight, &pool, tier, data) {
            total_runs += out.total_runs;
            let gaps: Vec<String> = out
                .team
                .iter()
                .filter_map(|e| {
                    let name = data
                        .poke(e.mon.id)
                        .map(|p| p.name.as_str())
                        .unwrap_or("?");
                    match e.tag.as_deref() {
                        Some("owned") => None,
                        Some("mega") => Some(format!("超级进化 {}", name)),
                        Some(t) if t.starts_with("rank:") => {
                            Some(format!("{} 升至 {}", name, &t[5..]))
                        }
                        Some("catch_shiny_mega") => Some(format!("获取异色超级 {}", name)),
                        _ => Some(format!("获取并练满 {}", name)),
                    }
                })
                .collect();
            lanes.push(TargetLaneResult {
                lane: spec.key.to_string(),
                label: spec.label.to_string(),
                team: out.team,
                stats: out.stats,
                trials: out.trials,
                gaps,
                total_runs: out.total_runs,
            });
        }
    }

    TargetResult { lanes, total_runs }
}
