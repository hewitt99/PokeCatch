//! Team search engine (`recommend`, `search_box`, `search_target`, `candy`)
//! supporting `parity` (60), `fast` (200 + Beam2 + light 2-swap), and `deep` (1000 + Beam + 2-swap).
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
use crate::underground::{
    run_under_floor_trial, run_under_trial, summarize_under_depth, UnderDepthSummary, UnderRankTip,
};
use crate::stats::{
    can_get_status, choose_move, learn_of, max_hp, stats_of, Mon, StatContext,
};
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
            // Fast: wider beam + light 2-swap so recommend escapes steel-physical local optima
            Self::Fast => TierConfig {
                screen: 24,
                confirm: 48,
                final_runs: 200,
                swap_rounds: 8,
                swap_cands: 32,
                beam_width: 2,
                two_swap: true,
            },
            // Deep tier: 48 / 120 / 1000 final runs + Beam + 2-swap
            Self::Deep => TierConfig {
                screen: 48,
                confirm: 120,
                final_runs: 1000,
                swap_rounds: 10,
                swap_cands: 40,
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
    } else if fight.kind == "underground" {
        data.under.team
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
        "raid" | "wb" | "candy" | "underground" | "legmega" | "mega" | "elite" | "league"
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
            // Fight specs may use tier 6/7 for chroma/capture; combat rank caps at 5.
            e.rank = fight.tier.min(5);
            if matches!(fight.kind.as_str(), "elite" | "legmega") || fight.tier > 0 {
                e.elite = fight.tier.min(5);
                e.rage_max = 1; // mark as boss-like so status heuristic respects BOSS_STATUS
            }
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
        "underground" => {
            // Theme-typed wild foes so full-dex heuristic prefers coverage over pure HP walls
            // (empty foes previously ranked Blissey/Slaking first and poisoned recommend seeds).
            let theme = fight
                .under_theme
                .as_deref()
                .and_then(|k| data.under.themes.iter().find(|t| t.key == k))
                .or_else(|| data.under.themes.first());
            if let Some(th) = theme {
                let dex_max = fight.under_dex_max.unwrap_or(493).max(151);
                let mut n = 0usize;
                for p in &data.pokemon {
                    if p.is_art || p.is_mega || p.legendary || p.mythical || p.baby {
                        continue;
                    }
                    if p.id < 1 || p.id > dex_max {
                        continue;
                    }
                    if !th.types.iter().any(|&t| p.has_type(t)) {
                        continue;
                    }
                    let lv = 70 + (n as i32) * 5;
                    foes.push(Mon::new_foe(
                        format!("h{}", foes.len()),
                        p.id,
                        lv.min(data.cfg.max_level),
                        false,
                    ));
                    n += 1;
                    if n >= 6 {
                        break;
                    }
                }
            }
        }
        _ => {}
    }
    foes
}

/// Best damaging-move effectiveness this ally can land on `foe_types` from its learnset.
fn best_coverage_eff(ally: &Mon, foe_types: &[u8], data: &GameData) -> f64 {
    let Some(p) = data.poke(ally.id) else {
        return 1.0;
    };
    let mut best = 0.0_f64;
    for (lv, mid) in learn_of(ally, p, data) {
        if lv > ally.level {
            continue;
        }
        let mv = &data.moves[mid as usize];
        let pow = crate::stats::move_power(mv, data);
        if pow <= 0.0 {
            continue;
        }
        let eff = data.type_eff(mv.ty, foe_types, false);
        if eff > best {
            best = eff;
        }
    }
    if best <= 0.0 {
        1.0
    } else {
        best
    }
}

/// How well ally types resist the foe's typing (lower incoming mult → higher score).
fn type_resist_score(ally_types: &[u8], foe_types: &[u8], data: &GameData) -> f64 {
    if foe_types.is_empty() {
        return 1.0;
    }
    let mut worst = 0.0_f64;
    for &fty in foe_types {
        let eff = data.type_eff(fty, ally_types, false);
        if eff > worst {
            worst = eff;
        }
    }
    // 0× → 3.0, 0.25× → 2.5, 0.5× → 2.0, 1× → 1.0, 2× → 0.35, 4× → 0.1
    match worst {
        x if x <= 0.0 => 3.0,
        x if x <= 0.25 => 2.5,
        x if x <= 0.5 => 2.0,
        x if x <= 1.0 => 1.0,
        x if x <= 2.0 => 0.35,
        _ => 0.1,
    }
}

fn status_kind_weight(st: crate::data::StatusKind, boss_like: bool) -> f64 {
    // Elite/legendary bosses shrug off paralysis (BOSS_STATUS.PARA_BLOCK); sleep/freeze still matter.
    match st {
        crate::data::StatusKind::Sleep => 1.2,
        crate::data::StatusKind::Paralysis => {
            if boss_like {
                0.28
            } else {
                0.85
            }
        }
        crate::data::StatusKind::Burn | crate::data::StatusKind::Poison => 0.7,
        crate::data::StatusKind::Freeze => 0.95,
        crate::data::StatusKind::Confusion => 0.45,
        _ => 0.3,
    }
}

/// Best status / disruption utility against a living foe (sleep/para/burn/etc.).
/// Unlike `pick_status_move` (last learnset hit, mirrors in-battle AI), this takes the **best**
/// status option so Hypno's Hypnosis is not overshadowed by a later Confusion learn.
fn status_utility(ally: &Mon, foe: &Mon, data: &GameData) -> f64 {
    let Some(p) = data.poke(ally.id) else {
        return 0.0;
    };
    let Some(fp) = data.poke(foe.id) else {
        return 0.0;
    };
    let boss_like = foe.elite > 0 || foe.rage_max > 0;
    let foe_types = fp.type_slice();
    let mut best = 0.0_f64;
    for (lv, mid) in learn_of(ally, p, data) {
        if lv > ally.level {
            continue;
        }
        let mv = &data.moves[mid as usize];
        let Some((st, raw_ch, _)) = mv.status_effect else {
            continue;
        };
        if crate::stats::move_power(mv, data) > 0.0 {
            // Damaging+secondary status: weaker for "status core" seeding.
            continue;
        }
        if !can_get_status(foe, st, data) {
            continue;
        }
        if data.type_eff(mv.ty, foe_types, true) == 0.0 {
            continue;
        }
        let chance = if mv.raw_acc > 0.0 {
            mv.raw_acc.min(mv.status_cap)
        } else {
            raw_ch.min(mv.status_cap)
        };
        let mut s = status_kind_weight(st, boss_like) * (chance / 100.0).clamp(0.35, 1.0);
        let offense = p.stats.atk.max(p.stats.spa);
        if offense <= 85 {
            s *= 1.85;
        } else if offense >= 120 {
            s *= 0.4;
        }
        // Soft survivability: boost walls, but do not zero out neutral sleep cores (Hypno).
        let resist = type_resist_score(p.type_slice(), foe_types, data);
        s *= 0.65 + 0.35 * resist;
        let bulk = (p.stats.hp as f64) * ((p.stats.def + p.stats.spd) as f64);
        s *= (bulk / 18_000.0).clamp(0.55, 1.35);
        if s > best {
            best = s;
        }
    }
    best
}

/// Fast individual matchup score for candidate ranking & initial seed selection.
pub fn score_candidate(
    fight: &FightSpec,
    mon: &MonInput,
    foes: &[Mon],
    data: &GameData,
) -> f64 {
    let elite_cap = if is_elite_rules(fight) {
        // Chroma / capture remap uses tier 6/7 in fight specs; combat caps at V.
        fight.tier.min(5)
    } else {
        0
    };
    let ctx = StatContext {
        zone_level_cap: None,
        elite_tier_cap: elite_cap,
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
    let ally_types = ally_p
        .map(|p| p.type_slice())
        .unwrap_or(&[]);
    let mut off_sum = 0.0;
    let mut def_sum = 0.0;
    let mut resist_sum = 0.0;
    let mut cover_sum = 0.0;
    let mut status_sum = 0.0;
    for foe in foes {
        let foe_p = data.poke(foe.id);
        let foe_types = foe_p
            .map(|p| p.type_slice())
            .unwrap_or(&[]);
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

        let cover = best_coverage_eff(&ally, foe_types, data);
        cover_sum += cover;
        resist_sum += type_resist_score(ally_types, foe_types, data);
        status_sum += status_utility(&ally, foe, data);
    }

    let nf = foes.len() as f64;
    // Coverage / resist / status keep steel walls & status cores ahead of glass ice attackers
    // that only look strong on a single SE STAB (Latias shiny recommend regression).
    (off_sum / nf) * 1.15
        + (def_sum / nf) * 38.0
        + (cover_sum / nf) * 55.0
        + (resist_sum / nf) * 70.0
        + (status_sum / nf) * 95.0
        + base_stat_score * 0.12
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
        let mut seen_legend_base: HashSet<i32> = HashSet::new();
        for (i, e) in pool.iter().enumerate() {
            if let Some(p) = data.poke(e.mon.id) {
                if p.is_legend {
                    // One entry per base species — otherwise Arceus/Genesect formes crowd out Dialga.
                    if seen_legend_base.insert(p.base_id) {
                        leg_idxs.push(i);
                    }
                } else {
                    non_leg_idxs.push(i);
                }
            }
        }
        // Top unique matchup legends as anchors (Dialga must not be buried under forme spam)
        for &li in leg_idxs.iter().take(8) {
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

    // Seed 5–6: Control cores — pack status + unique legend + mega, then resist fill.
    // Pure heuristic greed prefers glass steel/bug attackers that screen at 0% (Latias shiny).
    {
        let foes = sample_foes_for_heuristic(fight, data);
        let fully_evolved = |id: i32| -> bool {
            data.evolutions
                .get(&id)
                .map_or(true, |edges| edges.is_empty())
        };
        let resist_of = |idx: usize| -> f64 {
            let Some(ap) = data.poke(pool[idx].mon.id) else {
                return 0.0;
            };
            let ally_types = ap.type_slice();
            let ally = pool[idx].mon.to_mon(data);
            foes.iter()
                .map(|f| {
                    data.poke(f.id).map_or(0.0, |fp| {
                        type_resist_score(ally_types, fp.type_slice(), data) * 2.0
                            + best_coverage_eff(&ally, fp.type_slice(), data)
                    })
                })
                .sum()
        };
        // Pure sleep support score (Hypno-class). Sing tanks (Lapras/Blissey) look
        // bulk-pretty but die to dragon STAB / never outpace Hypnosis cores in Mega Raid.
        let sleep_of = |idx: usize| -> f64 {
            let id = pool[idx].mon.id;
            if !fully_evolved(id) {
                return 0.0;
            }
            let Some(p) = data.poke(id) else {
                return 0.0;
            };
            let ally = pool[idx].mon.to_mon(data);
            let mut best = 0.0_f64;
            for f in &foes {
                let Some(fp) = data.poke(f.id) else {
                    continue;
                };
                for (lv, mid) in learn_of(&ally, p, data) {
                    if lv > ally.level {
                        continue;
                    }
                    let mv = &data.moves[mid as usize];
                    let Some((st, raw_ch, _)) = mv.status_effect else {
                        continue;
                    };
                    if st != crate::data::StatusKind::Sleep {
                        continue;
                    }
                    if crate::stats::move_power(mv, data) > 0.0 {
                        continue;
                    }
                    if !can_get_status(f, st, data) {
                        continue;
                    }
                    if data.type_eff(mv.ty, fp.type_slice(), true) == 0.0 {
                        continue;
                    }
                    let chance = if mv.raw_acc > 0.0 {
                        mv.raw_acc.min(mv.status_cap)
                    } else {
                        raw_ch.min(mv.status_cap)
                    };
                    // Nonlinear accuracy: Spore/Hypnosis beat Sing more than raw %.
                    let acc = (chance / 100.0).clamp(0.35, 1.0);
                    let mut s = acc * acc * (0.55 + 0.45 * acc);
                    let offense = p.stats.atk.max(p.stats.spa);
                    // Dedicated sleepers only — exclude Gardevoir-class attackers.
                    if offense > 95 {
                        continue;
                    }
                    if offense <= 75 {
                        s *= 1.65;
                    } else if offense <= 85 {
                        s *= 1.35;
                    }
                    // Prefer bulky sleepers (Hypno) over powder glass (Jumpluff).
                    let bulk = (p.stats.hp as f64) * ((p.stats.def + p.stats.spd) as f64);
                    s *= (bulk / 15_500.0).clamp(0.4, 1.2);
                    // Hard resist weight — Lapras ice is 2× to dragon and must lose to Hypno.
                    let resist = type_resist_score(p.type_slice(), fp.type_slice(), data);
                    s *= resist.powf(1.15);
                    // Sing/Yawn tanks with huge bulk but poor matchup still inflate — soft cap.
                    if chance < 58.0 && resist < 1.2 {
                        s *= 0.55;
                    }
                    best = best.max(s);
                }
            }
            best
        };

        let mut sleep_idxs: Vec<usize> = (0..pool.len()).collect();
        sleep_idxs.retain(|&i| sleep_of(i) > 0.05);
        sleep_idxs.sort_by(|&a, &b| {
            sleep_of(b)
                .partial_cmp(&sleep_of(a))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(
                    pool[b]
                        .heuristic
                        .partial_cmp(&pool[a].heuristic)
                        .unwrap_or(std::cmp::Ordering::Equal),
                )
        });

        let mut legend_idxs: Vec<usize> = Vec::new();
        let mut seen_base: HashSet<i32> = HashSet::new();
        for (i, e) in pool.iter().enumerate() {
            if let Some(p) = data.poke(e.mon.id) {
                if p.is_legend && seen_base.insert(p.base_id) {
                    legend_idxs.push(i);
                }
            }
        }
        legend_idxs.sort_by(|&a, &b| {
            (resist_of(b) * 8.0 + pool[b].heuristic * 0.05)
                .partial_cmp(&(resist_of(a) * 8.0 + pool[a].heuristic * 0.05))
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        let mega_idx = pool
            .iter()
            .position(|e| data.poke(e.mon.id).map_or(false, |p| p.is_mega));
        let steel_wall_idx = pool.iter().position(|e| {
            data.poke(e.mon.id).map_or(false, |p| {
                !p.is_legend
                    && !p.is_mega
                    && fully_evolved(p.id)
                    && data
                        .type_by_name
                        .get("steel")
                        .map_or(false, |&t| p.has_type(t))
            })
        });

        // Micro-probe top sleepers with a fixed legend/mega/wall pack so heuristic
        // Sing-tanks that screen at 0% do not monopolize every control seed.
        if !sleep_idxs.is_empty() {
            let probe_legend = legend_idxs.first().copied();
            let mut probed: Vec<(usize, f64, usize)> = Vec::new();
            for &si in sleep_idxs.iter().take(6) {
                let mut order: Vec<usize> = Vec::with_capacity(8);
                let mut used = HashSet::new();
                let mut push = |idx: usize| {
                    if used.insert(idx) {
                        order.push(idx);
                    }
                };
                push(si);
                if let Some(li) = probe_legend {
                    push(li);
                }
                if let Some(mi) = mega_idx {
                    push(mi);
                }
                if let Some(wi) = steel_wall_idx {
                    push(wi);
                }
                let mut rest: Vec<usize> = (0..pool.len()).collect();
                rest.sort_by(|&a, &b| {
                    (resist_of(b) * 5.0 + pool[b].heuristic * 0.03)
                        .partial_cmp(&(resist_of(a) * 5.0 + pool[a].heuristic * 0.03))
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                for i in rest {
                    push(i);
                }
                let team = fill_greedy(&order);
                if team.len() < slots.saturating_sub(1).max(3) {
                    continue;
                }
                let st = eval_team_summary(fight, &team_mon_inputs(&team), 0, 12, data);
                probed.push((st.wins, sleep_of(si), si));
            }
            probed.sort_by(|a, b| {
                b.0.cmp(&a.0)
                    .then(b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
            });
            if probed.iter().any(|p| p.0 > 0) {
                let mut ordered = Vec::with_capacity(sleep_idxs.len());
                let mut used = HashSet::new();
                for &(_, _, si) in &probed {
                    if used.insert(si) {
                        ordered.push(si);
                    }
                }
                for si in sleep_idxs {
                    if used.insert(si) {
                        ordered.push(si);
                    }
                }
                sleep_idxs = ordered;
            }
        }

        let mut build_control = |sleep_pick: Option<usize>, legend_pick: Option<usize>| {
            let mut order: Vec<usize> = Vec::with_capacity(pool.len());
            let mut used = HashSet::new();
            let mut push = |idx: usize| {
                if used.insert(idx) {
                    order.push(idx);
                }
            };
            if let Some(si) = sleep_pick {
                push(si);
            }
            if let Some(li) = legend_pick {
                push(li);
            }
            if let Some(mi) = mega_idx {
                push(mi);
            }
            if let Some(wi) = steel_wall_idx {
                push(wi);
            }
            let mut rest: Vec<usize> = (0..pool.len()).collect();
            rest.sort_by(|&a, &b| {
                (resist_of(b) * 5.0 + sleep_of(b) * 4.0 + pool[b].heuristic * 0.03)
                    .partial_cmp(&(resist_of(a) * 5.0 + sleep_of(a) * 4.0 + pool[a].heuristic * 0.03))
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            for i in rest {
                push(i);
            }
            push_if_new(fill_greedy(&order));
        };

        // Pack several sleep cores × Dialga-class legends (not only sleep_idxs[0]=Sing tank).
        let sleep_cores: Vec<usize> = sleep_idxs.iter().copied().take(3).collect();
        if sleep_cores.is_empty() {
            for &li in legend_idxs.iter().take(6) {
                build_control(None, Some(li));
            }
            build_control(None, None);
        } else {
            for &si in &sleep_cores {
                for &li in legend_idxs.iter().take(6) {
                    build_control(Some(si), Some(li));
                }
                build_control(Some(si), None);
            }
        }
        {
            let mut by_resist: Vec<usize> = (0..pool.len()).collect();
            by_resist.sort_by(|&a, &b| {
                (resist_of(b) * 6.0 + pool[b].heuristic * 0.04)
                    .partial_cmp(&(resist_of(a) * 6.0 + pool[a].heuristic * 0.04))
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            push_if_new(fill_greedy(&by_resist));
        }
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
            .then_with(|| a.mon.shiny.cmp(&b.mon.shiny)) // non-shiny first on ties
            .then_with(|| a.mon.id.cmp(&b.mon.id))
    });

    // Collapse shiny/non-shiny twins when the heuristic is effectively tied.
    // Otherwise the top-N swap window is half-wasted on duplicates (Latias shiny regression).
    let mut collapsed: Vec<PoolEntry> = Vec::with_capacity(pool.len());
    let mut best_by_id: HashMap<i32, usize> = HashMap::new();
    for e in pool {
        if let Some(&idx) = best_by_id.get(&e.mon.id) {
            let prev = &collapsed[idx];
            // Keep the first (already non-shiny-preferring on ties) unless this one scores higher.
            if e.heuristic > prev.heuristic + 1e-6 {
                collapsed[idx] = e;
            }
        } else {
            best_by_id.insert(e.mon.id, collapsed.len());
            collapsed.push(e);
        }
    }
    collapsed.sort_by(|a, b| {
        b.heuristic
            .partial_cmp(&a.heuristic)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.mon.id.cmp(&b.mon.id))
    });
    collapsed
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub under_depth: Option<UnderDepthSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub under_rank_tips: Option<Vec<UnderRankTip>>,
    pub total_runs: usize,
}

/// One theme plan from multi-channel underground search (uid-disjoint across plans).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnderMultiPlan {
    pub theme: String,
    pub team: Vec<PoolEntry>,
    pub mean_floor: f64,
    pub p50: i32,
    pub reach_150: f64,
    pub reach_200: f64,
    pub geode_legend: f64,
    pub geode_supreme: f64,
    pub n: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnderMultiResult {
    pub plans: Vec<UnderMultiPlan>,
    pub total_geode_legend: f64,
    pub total_geode_supreme: f64,
    pub themes_requested: Vec<String>,
    pub themes_planned: Vec<String>,
    pub skipped: Vec<String>,
    pub total_runs: usize,
}

fn depth_search_budget(tier: SearchTier) -> (usize, usize, usize) {
    // (candidate window, swap rounds, final depth MC seeds)
    match tier {
        SearchTier::Deep => (48, 5, 80),
        SearchTier::Fast => (32, 4, 40),
        SearchTier::Parity => (24, 3, 40),
    }
}

/// Probe + 1-swap screen, then depth MC for one underground theme on a filtered pool.
fn search_one_under_theme(
    fight: &FightSpec,
    pool: &[PoolEntry],
    tier: SearchTier,
    data: &GameData,
) -> Option<(Vec<PoolEntry>, UnderDepthSummary, usize)> {
    let team_n = team_size_for(fight, data);
    if pool.len() < team_n {
        return None;
    }
    let start = fight.under_start.unwrap_or(1).max(1);
    let best_rec = fight.under_best.unwrap_or(0).max(0);
    let mut probe = (best_rec + 10).max(start + 5).min(200);
    if data.under.guard_every > 0 && probe % data.under.guard_every == 0 {
        probe = (probe - 1).max(1);
    }
    let seeds = build_seed_teams(fight, pool, data);
    let mut best_team: Vec<PoolEntry> = seeds.into_iter().next().unwrap_or_default();
    if best_team.len() < team_n {
        return None;
    }
    let mut total_runs = 0usize;
    let (cand_limit, swap_rounds, depth_runs) = depth_search_budget(tier);
    let cand_limit = pool.len().min(cand_limit);

    let eval_probe = |t: &[PoolEntry], runs: &mut usize| -> f64 {
        let mi = team_mon_inputs(t);
        let mut sc = 0.0;
        for s in 0..8 {
            let r = run_under_floor_trial(fight, &mi, probe, s, data);
            *runs += 1;
            sc += (if r.win { 1.0 } else { 0.0 }) + 0.5 * r.prog;
        }
        sc
    };

    let mut best_score = eval_probe(&best_team, &mut total_runs);
    for _ in 0..swap_rounds {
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

    let mi = team_mon_inputs(&best_team);
    let mut depth_trials = Vec::with_capacity(depth_runs);
    for s in 0..depth_runs {
        depth_trials.push(run_under_trial(fight, &mi, 1000 + (s as i32), data));
        total_runs += 1;
    }
    let mut summary = summarize_under_depth(depth_trials, start, data);
    // Drop per-trial payload for multi-plan responses (keep aggregates only).
    summary.trials.clear();
    Some((best_team, summary, total_runs))
}

/// Full-dex underground recommend: build R5 pool, probe+swap, then depth MC.
/// Offline/CLI previously took heuristic top-3 only (Blissey/Slaking tanks) — that path is gone.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UnderRecommendResult {
    pub rank: u8,
    pub team: Vec<PoolEntry>,
    pub mean_floor: f64,
    pub p50: i32,
    pub reach_150: f64,
    pub reach_200: f64,
    pub geode_legend: f64,
    pub geode_supreme: f64,
    pub n: usize,
    pub total_runs: usize,
}

pub fn search_under_recommend(
    fight: &FightSpec,
    tier: SearchTier,
    exclude: &[ExcludeKey],
    exclude_ids: &[i32],
    data: &GameData,
) -> Option<UnderRecommendResult> {
    let rank = rank_cap_for(fight, data);
    let mut pool = build_recommend_pool_ex(fight, rank, exclude, exclude_ids, data);
    let pool_cap = match tier {
        SearchTier::Deep => 96,
        SearchTier::Fast => 64,
        SearchTier::Parity => 48,
    };
    pool.truncate(pool_cap);
    let (team, summary, total_runs) = search_one_under_theme(fight, &pool, tier, data)?;
    Some(UnderRecommendResult {
        rank,
        team,
        mean_floor: summary.mean_floor,
        p50: summary.p50,
        reach_150: summary.reach_150,
        reach_200: summary.reach_200,
        geode_legend: summary.geode_legend,
        geode_supreme: summary.geode_supreme,
        n: summary.runs,
        total_runs,
    })
}

/// Full-dex candy recommend: probe floor screen + depth MC (same bug class as underground).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CandyRecommendResult {
    pub rank: u8,
    pub team: Vec<PoolEntry>,
    pub mean_floor: f64,
    pub p50: i32,
    pub reach_10: f64,
    pub reach_20: f64,
    pub reach_40: f64,
    pub n: usize,
    pub total_runs: usize,
}

fn search_one_candy(
    fight: &FightSpec,
    pool: &[PoolEntry],
    tier: SearchTier,
    data: &GameData,
) -> Option<(Vec<PoolEntry>, CandyDepthSummary, usize)> {
    let team_n = team_size_for(fight, data);
    if pool.len() < team_n {
        return None;
    }
    let mut probe = fight.candy_start.unwrap_or(20).max(20);
    if probe % 5 == 0 {
        probe -= 1;
    }
    let seeds = build_seed_teams(fight, pool, data);
    let mut best_team: Vec<PoolEntry> = seeds.into_iter().next().unwrap_or_default();
    if best_team.len() < team_n {
        return None;
    }
    let mut total_runs = 0usize;
    let (cand_limit, swap_rounds, depth_runs) = depth_search_budget(tier);
    let cand_limit = pool.len().min(cand_limit);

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

    let mut best_score = eval_probe(&best_team, &mut total_runs);
    for _ in 0..swap_rounds {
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

    let mi = team_mon_inputs(&best_team);
    let mut depth_trials = Vec::with_capacity(depth_runs);
    for s in 0..depth_runs {
        depth_trials.push(run_candy_trial(fight, &mi, 1000 + (s as i32), data));
        total_runs += 1;
    }
    let summary = summarize_candy_depth(depth_trials);
    Some((best_team, summary, total_runs))
}

pub fn search_candy_recommend(
    fight: &FightSpec,
    tier: SearchTier,
    exclude: &[ExcludeKey],
    exclude_ids: &[i32],
    data: &GameData,
) -> Option<CandyRecommendResult> {
    let rank = rank_cap_for(fight, data);
    let mut pool = build_recommend_pool_ex(fight, rank, exclude, exclude_ids, data);
    let pool_cap = match tier {
        SearchTier::Deep => 96,
        SearchTier::Fast => 64,
        SearchTier::Parity => 48,
    };
    pool.truncate(pool_cap);
    let (team, summary, total_runs) = search_one_candy(fight, &pool, tier, data)?;
    Some(CandyRecommendResult {
        rank,
        team,
        mean_floor: summary.mean_floor,
        p50: summary.p50,
        reach_10: summary.reach_10,
        reach_20: summary.reach_20,
        reach_40: summary.reach_40,
        n: summary.runs,
        total_runs,
    })
}

/// Multi-theme underground plans: greedily lock the theme whose best remaining team
/// has the highest legend-geode EV, remove those uids, repeat (≤4 themes).
pub fn search_under_multi(
    base: &FightSpec,
    themes: &[String],
    box_mons: &[PoolEntry],
    tier: SearchTier,
    force_max_level: bool,
    data: &GameData,
) -> UnderMultiResult {
    let mut themes: Vec<String> = themes
        .iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    themes.dedup();
    if themes.len() > 4 {
        themes.truncate(4);
    }
    let themes_requested = themes.clone();

    let mut fight = base.clone();
    fight.kind = "underground".into();
    if fight.under_start.is_none() {
        fight.under_start = Some(150);
    }
    if fight.under_best.is_none() {
        fight.under_best = Some(179);
    }
    if fight.under_dex_max.is_none() {
        fight.under_dex_max = Some(493);
    }
    if fight.under_force_max_level.is_none() {
        fight.under_force_max_level = Some(force_max_level);
    }

    let full_pool = build_box_pool(&fight, box_mons, false, true, data);
    let team_n = team_size_for(&fight, data);
    let mut used: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut remaining = themes;
    let mut plans = Vec::new();
    let mut skipped = Vec::new();
    let mut total_runs = 0usize;

    while !remaining.is_empty() && plans.len() < 4 {
        let avail: Vec<PoolEntry> = full_pool
            .iter()
            .filter(|e| !used.contains(&e.mon.uid))
            .cloned()
            .collect();
        if avail.len() < team_n {
            skipped.extend(remaining.drain(..));
            break;
        }

        let mut best: Option<(usize, String, Vec<PoolEntry>, UnderDepthSummary, usize)> = None;
        for (i, theme) in remaining.iter().enumerate() {
            let mut f = fight.clone();
            f.under_theme = Some(theme.clone());
            f.key = format!(
                "underground:{}:{}",
                theme,
                f.under_start.unwrap_or(150)
            );
            if let Some((team, summary, runs)) = search_one_under_theme(&f, &avail, tier, data) {
                let better = match &best {
                    None => true,
                    Some((_, _, _, prev, _)) => {
                        summary.geode_legend > prev.geode_legend + 1e-12
                            || ((summary.geode_legend - prev.geode_legend).abs() < 1e-12
                                && summary.geode_supreme > prev.geode_supreme + 1e-12)
                            || ((summary.geode_legend - prev.geode_legend).abs() < 1e-12
                                && (summary.geode_supreme - prev.geode_supreme).abs() < 1e-12
                                && summary.mean_floor > prev.mean_floor + 1e-9)
                    }
                };
                if better {
                    best = Some((i, theme.clone(), team, summary, runs));
                }
            }
        }

        let Some((idx, theme, team, summary, runs)) = best else {
            skipped.extend(remaining.drain(..));
            break;
        };
        total_runs += runs;
        for e in &team {
            used.insert(e.mon.uid.clone());
        }
        plans.push(UnderMultiPlan {
            theme: theme.clone(),
            team,
            mean_floor: summary.mean_floor,
            p50: summary.p50,
            reach_150: summary.reach_150,
            reach_200: summary.reach_200,
            geode_legend: summary.geode_legend,
            geode_supreme: summary.geode_supreme,
            n: summary.runs,
        });
        remaining.remove(idx);
    }
    skipped.extend(remaining);

    let total_geode_legend: f64 = plans.iter().map(|p| p.geode_legend).sum();
    let total_geode_supreme: f64 = plans.iter().map(|p| p.geode_supreme).sum();
    let themes_planned: Vec<String> = plans.iter().map(|p| p.theme.clone()).collect();

    UnderMultiResult {
        plans,
        total_geode_legend,
        total_geode_supreme,
        themes_requested,
        themes_planned,
        skipped,
        total_runs,
    }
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
            under_depth: None,
            under_rank_tips: None,
            total_runs: 0,
        };
    }

    // Underground: probe screen + depth MC + rank-up tips
    if fight.kind == "underground" {
        let start = fight.under_start.unwrap_or(1).max(1);
        let best = fight.under_best.unwrap_or(0).max(0);
        let mut probe = (best + 10).max(start + 5).min(200);
        if data.under.guard_every > 0 && probe % data.under.guard_every == 0 {
            probe = (probe - 1).max(1);
        }
        let pool = build_box_pool(fight, box_mons, false, true, data);
        let seeds = build_seed_teams(fight, &pool, data);
        let mut best_team: Vec<PoolEntry> = seeds.into_iter().next().unwrap_or_default();
        let mut total_runs = 0usize;

        let eval_probe = |t: &[PoolEntry], runs: &mut usize| -> f64 {
            let mi = team_mon_inputs(t);
            let mut sc = 0.0;
            for s in 0..8 {
                let r = run_under_floor_trial(fight, &mi, probe, s, data);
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
            depth_trials.push(run_under_trial(fight, &mi, 1000 + (s as i32), data));
            total_runs += 1;
        }
        let summary = summarize_under_depth(depth_trials, start, data);
        let base_mean = summary.mean_floor;

        // Rank-up tips: try +1..RANK_MAX on each slot (20 seeds)
        let mut tips = Vec::new();
        let tip_seeds = 20i32;
        for (idx, entry) in best_team.iter().enumerate() {
            let from = entry.mon.rank;
            if from >= data.cfg.rank_max {
                continue;
            }
            let to = (from + 1).min(data.cfg.rank_max);
            let mut hypo = mi.clone();
            if let Some(m) = hypo.get_mut(idx) {
                m.rank = to;
            }
            let mut trials = Vec::with_capacity(tip_seeds as usize);
            for s in 0..tip_seeds {
                trials.push(run_under_trial(fight, &hypo, 2000 + s, data));
                total_runs += 1;
            }
            let tip_sum = summarize_under_depth(trials, start, data);
            if tip_sum.mean_floor > base_mean + 0.5 {
                tips.push(UnderRankTip {
                    uid: entry.mon.uid.clone(),
                    id: entry.mon.id,
                    from_rank: from,
                    to_rank: to,
                    mean_floor: tip_sum.mean_floor,
                    delta_floor: tip_sum.mean_floor - base_mean,
                    geode_legend: tip_sum.geode_legend,
                    geode_supreme: tip_sum.geode_supreme,
                });
            }
        }
        tips.sort_by(|a, b| {
            b.delta_floor
                .partial_cmp(&a.delta_floor)
                .unwrap_or(std::cmp::Ordering::Equal)
        });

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
            candy_depth: None,
            under_depth: Some(summary),
            under_rank_tips: Some(tips),
            total_runs,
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
            under_depth: None,
            under_rank_tips: None,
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
        under_depth: None,
        under_rank_tips: None,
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

fn target_entry_cost(entry: &PoolEntry, orig_rank: u8, data: &GameData) -> i32 {
    let tag = entry.tag.as_deref();
    if tag == Some("owned") {
        return 0;
    }
    let is_legend = data.poke(entry.mon.id).map_or(false, |p| p.is_legend);
    let delta = entry.mon.rank.saturating_sub(orig_rank) as i32;
    let rank_cost = if is_legend { delta * 100 } else { delta * 10 };
    match tag {
        Some("mega") => if entry.mon.shiny { 60 } else { 40 },
        Some(t) if t.starts_with("mega:r") => (if entry.mon.shiny { 60 } else { 40 }) + rank_cost,
        Some(t) if t.starts_with("rank:") => rank_cost,
        Some("catch_shiny_mega") => 250 + (entry.mon.rank as i32) * if is_legend { 100 } else { 10 },
        _ => (if is_legend { 300 } else { 80 }) + (entry.mon.rank as i32) * if is_legend { 100 } else { 10 },
    }
}

fn cmp_pool_entry(
    a: &PoolEntry,
    b: &PoolEntry,
    orig_ranks: &HashMap<&str, u8>,
    data: &GameData,
) -> std::cmp::Ordering {
    const EPS: f64 = 1e-6;
    if (b.heuristic - a.heuristic).abs() > EPS {
        return b
            .heuristic
            .partial_cmp(&a.heuristic)
            .unwrap_or(std::cmp::Ordering::Equal);
    }
    let ca = target_entry_cost(
        a,
        a.source_uid
            .as_deref()
            .and_then(|u| orig_ranks.get(u).copied())
            .unwrap_or(0),
        data,
    );
    let cb = target_entry_cost(
        b,
        b.source_uid
            .as_deref()
            .and_then(|u| orig_ranks.get(u).copied())
            .unwrap_or(0),
        data,
    );
    ca.cmp(&cb)
        .then_with(|| a.away.cmp(&b.away))
        .then_with(|| a.mon.uid.cmp(&b.mon.uid))
}

#[inline]
fn meets_target_rate(stats: &EvalStats) -> bool {
    stats.n > 0 && stats.wins * 10 >= stats.n * 9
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
    let lane_rank_cap = spec.rank_cap.min(fight_rank_max);
    let hypo_rank = lane_rank_cap;
    let owned_up_rank = lane_rank_cap;

    let mut owned_exact_ids: HashSet<i32> = HashSet::new();
    let mut owned_species: HashSet<i32> = HashSet::new();
    let mut orig_ranks: HashMap<&str, u8> = HashMap::new();
    for e in box_mons {
        owned_exact_ids.insert(e.mon.id);
        owned_species.insert(e.mon.id);
        orig_ranks.insert(e.mon.uid.as_str(), e.mon.rank);
        if let Some(p) = data.poke(e.mon.id) {
            owned_species.insert(p.base_id);
        }
    }

    // 1. Owned box specimens first (leveled to Lv.100, keeping real rank/shiny/taste)
    let mut owned_list: Vec<PoolEntry> = Vec::new();
    // Deduplicate upgrades per target (id, shiny, rank), keeping the highest-orig-rank (lowest-cost) source.
    let mut best_upgrades: HashMap<(i32, bool, u8), (u8, PoolEntry)> = HashMap::new();
    let mut insert_upgrade = |orig_rank: u8, cand: PoolEntry| {
        let key = (cand.mon.id, cand.mon.shiny, cand.mon.rank);
        let replace = match best_upgrades.get(&key) {
            None => true,
            Some((prev_rank, prev)) => {
                orig_rank > *prev_rank
                    || (orig_rank == *prev_rank && !cand.away && prev.away)
                    || (orig_rank == *prev_rank
                        && cand.away == prev.away
                        && cand.heuristic > prev.heuristic + 1e-9)
            }
        };
        if replace {
            best_upgrades.insert(key, (orig_rank, cand));
        }
    };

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

        // Hypothetical rank upgrade of owned mon (capped by this lane's rank_cap)
        if owned_up_rank > e.mon.rank {
            let mut up = e.clone();
            up.mon.uid = format!("up:{}:r{}", e.mon.uid, owned_up_rank);
            up.mon.level = max_lv;
            up.mon.rank = owned_up_rank;
            up.source_uid = Some(e.mon.uid.clone());
            up.tag = Some(format!("rank:{}", owned_up_rank));
            up.heuristic = score_candidate(fight, &up.mon, &foes, data);
            insert_upgrade(e.mon.rank, up);
        }

        // Hypothetical Mega upgrade of non-Mega owned mon (skip already-owned Mega species)
        let is_mega = data.poke(e.mon.id).map_or(false, |p| p.is_mega);
        let base_id = data.poke(e.mon.id).map(|p| p.base_id).unwrap_or(e.mon.id);
        if !is_mega {
            if let Some(megas) = data.mega_by_base.get(&base_id) {
                for &mid in megas {
                    if owned_exact_ids.contains(&mid) {
                        continue;
                    }
                    let Some(mp) = data.poke(mid) else { continue };
                    if mp.mega_stone_tier > spec.max_stone_tier {
                        continue;
                    }
                    if !can_enter_fight(fight, mid, data) {
                        continue;
                    }
                    // Keep real rank first (matches extension/src/target.js)
                    let mut mup = e.clone();
                    mup.mon.uid = format!("up:{}:mega{}:r{}", e.mon.uid, mid, e.mon.rank);
                    mup.mon.id = mid;
                    mup.mon.level = max_lv;
                    mup.source_uid = Some(e.mon.uid.clone());
                    mup.tag = Some("mega".to_string());
                    mup.heuristic = score_candidate(fight, &mup.mon, &foes, data);
                    insert_upgrade(e.mon.rank, mup);

                    // Separate Mega + rank upgrade candidate when lane allows higher rank
                    if owned_up_rank > e.mon.rank {
                        let mut mrup = e.clone();
                        mrup.mon.uid = format!("up:{}:mega{}:r{}", e.mon.uid, mid, owned_up_rank);
                        mrup.mon.id = mid;
                        mrup.mon.level = max_lv;
                        mrup.mon.rank = owned_up_rank;
                        mrup.source_uid = Some(e.mon.uid.clone());
                        mrup.tag = Some(format!("mega:r{}", owned_up_rank));
                        mrup.heuristic = score_candidate(fight, &mrup.mon, &foes, data);
                        insert_upgrade(e.mon.rank, mrup);
                    }
                }
            }
        }
    }

    let mut upgrades_list: Vec<PoolEntry> = best_upgrades.into_values().map(|(_, e)| e).collect();
    owned_list.sort_by(|a, b| cmp_pool_entry(a, b, &orig_ranks, data));
    upgrades_list.sort_by(|a, b| cmp_pool_entry(a, b, &orig_ranks, data));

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

    pool.sort_by(|a, b| cmp_pool_entry(a, b, &orig_ranks, data));
    pool
}

/// Downgrade redundant upgrades in a lane team while preserving `wins/n >= 0.9`
/// on the exact final seed window (`1000..1000+final_runs`).
fn prune_target_team(
    fight: &FightSpec,
    mut team: Vec<PoolEntry>,
    mut stats: EvalStats,
    mut trials: Vec<TrialResult>,
    owned_by_uid: &HashMap<String, PoolEntry>,
    top_owned: &[PoolEntry],
    final_runs: usize,
    data: &GameData,
) -> (Vec<PoolEntry>, EvalStats, Vec<TrialResult>, usize) {
    if !meets_target_rate(&stats) || final_runs == 0 {
        return (team, stats, trials, 0);
    }

    let mut extra_runs = 0usize;
    let mut changed = false;

    let orig_rank_of = |e: &PoolEntry| -> u8 {
        e.source_uid
            .as_deref()
            .and_then(|u| owned_by_uid.get(u))
            .map(|o| o.mon.rank)
            .unwrap_or(0)
    };

    let mut order: Vec<(usize, i32)> = team
        .iter()
        .enumerate()
        .filter_map(|(i, e)| {
            let cost = target_entry_cost(e, orig_rank_of(e), data);
            (cost > 0).then_some((i, cost))
        })
        .collect();
    order.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

    for (slot, orig_cost) in order {
        let cur = team[slot].clone();
        let orig = cur.source_uid.as_deref().and_then(|u| owned_by_uid.get(u));
        let orig_rank = orig.map(|o| o.mon.rank).unwrap_or(0);
        let tag = cur.tag.as_deref().unwrap_or("");
        let mut candidates: Vec<PoolEntry> = Vec::new();

        // Try cheapest replacements first: original owned mon -> top owned substitutes (for expensive slots)
        // -> lower-rank versions of the same upgrade.
        if let Some(o) = orig {
            candidates.push(o.clone());
        }
        if orig.is_none() || orig_cost >= 40 {
            for o in top_owned.iter().take(8) {
                if orig.map_or(true, |x| x.mon.uid != o.mon.uid) {
                    candidates.push(o.clone());
                }
            }
        }
        if tag.starts_with("mega:r") {
            let cur_r = cur.mon.rank;
            if orig_rank < cur_r {
                for r in orig_rank..cur_r {
                    let mut c = cur.clone();
                    c.mon.rank = r;
                    let src = cur.source_uid.as_deref().unwrap_or(cur.mon.uid.as_str());
                    c.mon.uid = format!("up:{}:mega{}:r{}", src, cur.mon.id, r);
                    c.tag = Some(if r == orig_rank {
                        "mega".to_string()
                    } else {
                        format!("mega:r{}", r)
                    });
                    candidates.push(c);
                }
            }
        } else if tag.starts_with("rank:") {
            let cur_r = cur.mon.rank;
            if orig_rank + 1 < cur_r {
                for r in (orig_rank + 1)..cur_r {
                    let mut c = cur.clone();
                    c.mon.rank = r;
                    let src = cur.source_uid.as_deref().unwrap_or(cur.mon.uid.as_str());
                    c.mon.uid = format!("up:{}:r{}", src, r);
                    c.tag = Some(format!("rank:{}", r));
                    candidates.push(c);
                }
            }
        }

        if candidates.is_empty() {
            continue;
        }
        let mut without = team.clone();
        without.remove(slot);

        for cand in candidates {
            if !fits_team(fight, &without, &cand, data) {
                continue;
            }
            let mut trial_team = without.clone();
            trial_team.insert(slot, cand);
            let mi = team_mon_inputs(&trial_team);
            let st = eval_team_summary(fight, &mi, 1000, final_runs, data);
            extra_runs += final_runs;
            if meets_target_rate(&st) {
                team = trial_team;
                stats = st;
                changed = true;
                break;
            }
        }
    }

    if changed {
        let mi = team_mon_inputs(&team);
        let (st, tr) = eval_team_seeds(fight, &mi, 1000, final_runs, data);
        stats = st;
        trials = tr;
    }

    (team, stats, trials, extra_runs)
}

/// Target 4-lane hypothetical planner (`easy`, `mid`, `hard`, `ceiling`).
pub fn search_target(
    fight: &FightSpec,
    box_mons: &[PoolEntry],
    tier: SearchTier,
    data: &GameData,
) -> TargetResult {
    let rcap = rank_cap_for(fight, data);
    let cfg = tier.config();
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
            rank_cap: 2.min(rcap),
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

    // Precompute max-level owned specimens map & sorted list for post-search pruning.
    let foes = sample_foes_for_heuristic(fight, data);
    let max_lv = data.cfg.max_level;
    let mut owned_by_uid: HashMap<String, PoolEntry> = HashMap::new();
    let mut top_owned: Vec<PoolEntry> = Vec::new();
    for e in box_mons {
        if !can_enter_fight(fight, e.mon.id, data) {
            continue;
        }
        let mut owned = e.clone();
        owned.mon.level = max_lv;
        owned.source_uid = Some(e.mon.uid.clone());
        owned.tag = Some("owned".to_string());
        owned.heuristic = score_candidate(fight, &owned.mon, &foes, data);
        owned_by_uid.insert(e.mon.uid.clone(), owned.clone());
        top_owned.push(owned);
    }
    top_owned.sort_by(|a, b| {
        b.heuristic
            .partial_cmp(&a.heuristic)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.away.cmp(&b.away))
            .then_with(|| a.mon.uid.cmp(&b.mon.uid))
    });

    let mut lanes = Vec::new();
    let mut total_runs = 0usize;

    for spec in &lane_specs {
        let pool = build_target_pool(fight, box_mons, spec, data);
        if let Some(out) = search_from_pool(fight, &pool, tier, data) {
            let mut lane_runs = out.total_runs;
            let (team, stats, trials) = if spec.key != "ceiling" {
                let (t, s, tr, extra) = prune_target_team(
                    fight,
                    out.team,
                    out.stats,
                    out.trials,
                    &owned_by_uid,
                    &top_owned,
                    cfg.final_runs,
                    data,
                );
                lane_runs += extra;
                (t, s, tr)
            } else {
                (out.team, out.stats, out.trials)
            };
            total_runs += lane_runs;
            let gaps: Vec<String> = team
                .iter()
                .filter_map(|e| {
                    let name = data
                        .poke(e.mon.id)
                        .map(|p| p.name.as_str())
                        .unwrap_or("?");
                    match e.tag.as_deref() {
                        Some("owned") => None,
                        Some("mega") => Some(format!("超级进化 {}", name)),
                        Some(t) if t.starts_with("mega:r") => {
                            Some(format!("超级进化 {} 并升至 {}", name, &t[6..]))
                        }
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
                team,
                stats,
                trials,
                gaps,
                total_runs: lane_runs,
            });
        }
    }

    TargetResult { lanes, total_runs }
}

#[cfg(test)]
mod target_tests {
    use super::*;
    use std::path::PathBuf;

    fn load_gd() -> GameData {
        let mut p = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push("offline/data/game_data.json");
        let bytes = std::fs::read(&p).expect("offline/data/game_data.json must exist");
        GameData::from_json_bytes(&bytes).expect("parse game_data.json")
    }

    fn make_entry(uid: &str, id: i32, level: i32, rank: u8, shiny: bool) -> PoolEntry {
        PoolEntry {
            mon: MonInput {
                uid: uid.to_string(),
                id,
                level,
                xp: 0,
                rank,
                shiny,
                taste: None,
                ban: Vec::new(),
            },
            source_uid: None,
            away: false,
            tag: None,
            heuristic: 0.0,
        }
    }

    fn make_fight(key: &str, kind: &str, id: i32, foe: i32, reg: &str, tier: u8) -> FightSpec {
        serde_json::from_value(serde_json::json!({
            "key": key,
            "kind": kind,
            "id": id,
            "foe": foe,
            "reg": reg,
            "tier": tier,
            "chroma": 0,
            "step": tier,
            "ch": 0,
            "from": 0
        }))
        .expect("valid FightSpec")
    }

    #[test]
    fn target_pool_respects_lane_rank_cap_skips_owned_mega_and_dedups_source() {
        let gd = load_gd();
        let fight = make_fight("legmega:77191:7", "legmega", 77191, 77191, "kalos", 1);
        let box_mons = vec![
            // Two shiny Metagross (R0 and R2): upgrade to R2 should keep R2 owned / not R0->R2;
            // in hard (R3), upgrade to R3 must pick R2 (box_mg2) over R0 (box_mg0).
            make_entry("box_mg0", 376, 80, 0, true),
            make_entry("box_mg2", 376, 80, 2, true),
            // Already own Mega Lucario (74481) + base Lucario (448): must NOT generate mega upgrade for 74481.
            make_entry("box_luc", 448, 100, 0, false),
            make_entry("box_mluc", 74481, 100, 0, false),
            // Own Aggron (306) without Mega Aggron (73061): Mega in easy must keep real rank (R0).
            make_entry("box_agg", 306, 90, 0, true),
        ];

        let easy = LaneSpec {
            key: "easy",
            label: "常规目标",
            rank_cap: 0,
            max_stone_tier: 3,
            allow_new_legends: false,
            allow_shiny_mega: false,
            pool_cap: 200,
            upgrade_reserve: 80,
        };
        let easy_pool = build_target_pool(&fight, &box_mons, &easy, &gd);
        // No rank upgrade above source rank (or 0 for catch) in easy.
        for e in &easy_pool {
            let tag = e.tag.as_deref().unwrap_or("");
            assert!(
                !tag.starts_with("rank:") && !tag.starts_with("mega:r"),
                "easy lane must not generate rank-up tag, got {} tag {:?}",
                e.mon.uid,
                e.tag
            );
            if tag == "catch" || tag == "catch_shiny_mega" {
                assert_eq!(e.mon.rank, 0);
            }
            // Owned Mega Lucario must not have a new mega upgrade generated.
            if e.mon.id == 74481 {
                assert_ne!(tag, "mega");
                assert!(!tag.starts_with("mega:r"));
            }
        }
        // Mega Aggron upgrade keeps R0 and tag "mega".
        let magg = easy_pool
            .iter()
            .find(|e| e.mon.id == 73061 && e.tag.as_deref() == Some("mega"))
            .expect("expected Mega Aggron upgrade");
        assert_eq!(magg.mon.rank, 0);

        let hard = LaneSpec {
            key: "hard",
            label: "高阶目标",
            rank_cap: 3,
            max_stone_tier: 3,
            allow_new_legends: false,
            allow_shiny_mega: false,
            pool_cap: 400,
            upgrade_reserve: 120,
        };
        let hard_pool = build_target_pool(&fight, &box_mons, &hard, &gd);
        let mg_ups: Vec<_> = hard_pool
            .iter()
            .filter(|e| e.mon.id == 376 && e.mon.shiny && e.tag.as_deref() == Some("rank:3"))
            .collect();
        assert_eq!(mg_ups.len(), 1, "must deduplicate same (id, shiny, rank) upgrade");
        assert_eq!(
            mg_ups[0].source_uid.as_deref(),
            Some("box_mg2"),
            "must pick highest-orig-rank (lowest-cost) source"
        );
    }

    #[test]
    fn prune_reverts_unnecessary_rank_up_when_owned_already_meets_target() {
        let gd = load_gd();
        let fight = make_fight("zone:144", "zone", 144, 144, "kanto", 0);
        let ids = [483, 376, 462, 530, 208, 437];
        let mut owned_by_uid = HashMap::new();
        let mut owned_list = Vec::new();
        for (i, id) in ids.iter().enumerate() {
            let uid = format!("box_m{}", i);
            let mut e = make_entry(&uid, *id, 100, 0, false);
            e.source_uid = Some(uid.clone());
            e.tag = Some("owned".to_string());
            owned_by_uid.insert(uid, e.clone());
            owned_list.push(e);
        }

        // Upgrade slot 0 (Dialga) from R0 to R3 unnecessarily.
        let mut team = owned_list.clone();
        team[0].mon.uid = "up:box_m0:r3".to_string();
        team[0].mon.rank = 3;
        team[0].tag = Some("rank:3".to_string());

        let mi = team_mon_inputs(&team);
        let (stats, trials) = eval_team_seeds(&fight, &mi, 1000, 20, &gd);
        assert!(meets_target_rate(&stats), "upgraded baseline should win >= 90%, got {}/{}", stats.wins, stats.n);

        let (pruned, pstats, _ptrials, extra) = prune_target_team(
            &fight,
            team,
            stats,
            trials,
            &owned_by_uid,
            &owned_list,
            20,
            &gd,
        );
        assert!(extra > 0);
        assert!(meets_target_rate(&pstats));
        assert_eq!(pruned[0].tag.as_deref(), Some("owned"));
        assert_eq!(pruned[0].mon.rank, 0);
    }

    #[test]
    fn fits_team_enforces_single_mega_and_single_group_across_modes() {
        let gd = load_gd();
        for p in &gd.pokemon {
            if p.is_mega {
                assert_eq!(p.being_id, crate::data::MEGA_GROUP_ID, "mega {} being_id", p.id);
                assert_eq!(p.species_id, crate::data::MEGA_GROUP_ID, "mega {} species_id", p.id);
            }
        }
        assert_eq!(gd.poke(386).and_then(|p| p.single_group.as_deref()), Some("386"));

        let legmega = make_fight("legmega:77191:7", "legmega", 77191, 77191, "kalos", 1);
        let wb = make_fight("wb:493", "wb", 493, 493, "", 0);

        let m_venu = make_entry("m_venu", 70031, 100, 0, false);
        let m_charx = make_entry("m_charx", 70061, 100, 0, false);
        let p_kyogre = make_entry("p_kyogre", 73821, 100, 0, false);
        let m_mewtwo = make_entry("m_mewtwo", 71501, 100, 0, false);
        let mewtwo = make_entry("mewtwo", 150, 100, 0, false);
        let venu = make_entry("venu", 3, 100, 0, false);

        // Two Megas blocked in both elite (legmega) and non-elite (wb) modes.
        assert!(!fits_team(&legmega, &[m_venu.clone()], &m_charx, &gd));
        assert!(!fits_team(&wb, &[m_venu.clone()], &m_charx, &gd));
        // Primal Groudon/Kyogre count as Mega too.
        assert!(!fits_team(&legmega, &[p_kyogre.clone()], &m_venu, &gd));
        assert!(!fits_team(&wb, &[p_kyogre.clone()], &m_venu, &gd));
        // Legend Mega consumes both the Mega and Legend slot in legmega.
        assert!(!fits_team(&legmega, &[m_mewtwo.clone()], &mewtwo, &gd));
        assert!(!fits_team(&legmega, &[m_mewtwo.clone()], &m_venu, &gd));
        // One normal Mega + one normal Legend + same-base non-Mega allowed (matches Game.speciesOf).
        assert!(fits_team(&legmega, &[m_venu.clone()], &mewtwo, &gd));
        assert!(fits_team(&legmega, &[m_venu, mewtwo], &venu, &gd));

        // Exclusive form group (Deoxys 386) shares numeric species_id/being_id.
        let deoxys_forms: Vec<_> = gd
            .pokemon
            .iter()
            .filter(|p| p.single_group.as_deref() == Some("386"))
            .collect();
        if deoxys_forms.len() >= 2 {
            let d1 = make_entry("d1", deoxys_forms[0].id, 100, 0, false);
            let d2 = make_entry("d2", deoxys_forms[1].id, 100, 0, false);
            assert!(!fits_team(&wb, &[d1], &d2, &gd));
        }

        // Elite trial also trims a second Mega at battle start (matches Game.eliteTeam).
        let r_single = crate::battle::run_trial(
            &legmega,
            &[m_charx.mon.clone()],
            1000,
            &gd,
            false,
        );
        let r_double = crate::battle::run_trial(
            &legmega,
            &[m_charx.mon, m_mewtwo.mon],
            1000,
            &gd,
            false,
        );
        assert_eq!(r_single.win, r_double.win);
        assert!((r_single.prog - r_double.prog).abs() < 1e-12);
    }








    /// Latias shiny recommend regression: old fast search stuck on ~9% ice/steel physical
    /// cores; improved heuristic + wider fast beam must clear a weak baseline floor.
    #[test]
    fn recommend_fast_latias_shiny_beats_weak_steel_physical_floor() {
        let gd = load_gd();
        // tier 6 = chroma/shiny stage (maps to elite V combat strength)
        let fight = make_fight("legmega:73801:6", "legmega", 73801, 73801, "kalos", 6);

        let weak = vec![
            make_entry("w1", 64602, 100, 5, true),  // White Kyurem
            make_entry("w2", 589, 100, 5, true),    // Escavalier
            make_entry("w3", 72821, 100, 5, false), // Mega Gardevoir
            make_entry("w4", 282, 100, 5, true),    // Gardevoir
            make_entry("w5", 212, 100, 5, true),    // Scizor
            make_entry("w6", 625, 100, 5, true),    // Bisharp
        ];
        let weak_mi = team_mon_inputs(&weak);
        let (weak_stats, _) = eval_team_seeds(&fight, &weak_mi, 1000, 80, &gd);

        let rec = search_recommend(&fight, SearchTier::Fast, &[], Some(5), &gd)
            .expect("recommend must return a team");
        assert_eq!(rec.rank, 5);
        assert!(
            beats(&rec.stats, &weak_stats) || rec.stats.rate + 1e-9 >= 0.20,
            "fast recommend should beat the known-weak steel/ice core or reach ≥20% on Latias shiny; \
             got recommend {}/{} ({:.1}%) vs weak {}/{} ({:.1}%) team={:?}",
            rec.stats.wins,
            rec.stats.n,
            rec.stats.rate * 100.0,
            weak_stats.wins,
            weak_stats.n,
            weak_stats.rate * 100.0,
            rec.team.iter().map(|e| e.mon.id).collect::<Vec<_>>(),
        );
        // Prefer finding Dialga (483) or another steel wall / status core over pure ice spam.
        let ids: HashSet<i32> = rec.team.iter().map(|e| e.mon.id).collect();
        let steel_ty = gd.type_by_name.get("steel").copied();
        let has_counter = ids.contains(&483) // Dialga
            || ids.contains(&437) // Bronzong
            || ids.contains(&97) // Hypno
            || ids.iter().any(|&id| {
                gd.poke(id).map_or(false, |p| {
                    p.is_legend && steel_ty.map_or(false, |t| p.has_type(t))
                })
            });
        assert!(
            has_counter || rec.stats.rate + 1e-9 >= 0.35,
            "expected a type-resist/status counter piece (or ≥35% if another axis wins); team={:?}",
            rec.team.iter().map(|e| (e.mon.id, e.mon.shiny)).collect::<Vec<_>>(),
        );
    }

    /// Underground full-dex recommend must run probe+swap (not heuristic top-3 tanks).
    #[test]
    fn underground_recommend_escapes_blissey_slaking_seed() {
        let gd = load_gd();
        let fight = serde_json::from_value(serde_json::json!({
            "key": "underground:flooded:150",
            "kind": "underground",
            "id": 0,
            "foe": 0,
            "reg": "",
            "tier": 0,
            "chroma": 0,
            "step": 0,
            "ch": 0,
            "from": 0,
            "under_theme": "flooded",
            "under_start": 150,
            "under_best": 179,
            "under_dex_max": 493,
            "under_force_max_level": true
        }))
        .expect("under fight");

        let foes = sample_foes_for_heuristic(&fight, &gd);
        assert!(
            !foes.is_empty(),
            "underground heuristic must sample theme foes (else HP walls dominate)"
        );

        let rec = search_under_recommend(&fight, SearchTier::Parity, &[], &[], &gd)
            .expect("under recommend");
        assert_eq!(rec.team.len(), 3);
        assert!(
            rec.total_runs > rec.n,
            "probe swaps must add runs beyond final depth MC; total={} n={}",
            rec.total_runs,
            rec.n
        );
        let ids: Vec<i32> = rec.team.iter().map(|e| e.mon.id).collect();
        // Old offline path locked Blissey(242)+Slaking(289)+Mega Mewtwo Y(71502).
        assert!(
            !(ids.contains(&242) && ids.contains(&289)),
            "flooded recommend must not stick on Blissey+Slaking tank seed; got {:?}",
            ids
        );
    }
}
