//! JSON ABI exposed to Web Workers and Node.js via wasm-bindgen.

use crate::battle::{run_trial, run_xp_trial, FightSpec, MonInput, TrialResult};
use crate::data::GameData;
use crate::modes::{
    run_candy_floor_trial, run_candy_trial, summarize_candy_depth, wb_evaluate, wb_plan,
};
use crate::underground::{
    dump_under_plan, run_under_floor_trial, run_under_trial, summarize_under_depth,
};
use crate::search::{
    build_recommend_pool_ex, build_seed_teams, eval_team_summary, rank_cap_for, search_box,
    search_candy_recommend, search_recommend_ex, search_target, search_under_multi,
    search_under_recommend, EvalStats, ExcludeKey, PoolEntry, SearchTier,
};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use wasm_bindgen::prelude::*;

static GAME_DATA: OnceLock<GameData> = OnceLock::new();

#[wasm_bindgen]
pub fn init_game_data(bytes: &[u8]) -> Result<String, JsValue> {
    if GAME_DATA.get().is_some() {
        return Ok("{\"ok\":true,\"cached\":true}".to_string());
    }
    let gd = GameData::from_json_bytes(bytes).map_err(|e| JsValue::from_str(&e))?;
    let summary = format!(
        "{{\"ok\":true,\"pokemon\":{},\"moves\":{},\"fights\":{}}}",
        gd.pokemon.len(),
        gd.moves.len(),
        gd.fights.len()
    );
    let _ = GAME_DATA.set(gd);
    Ok(summary)
}

#[derive(Deserialize)]
#[serde(tag = "op")]
enum ApiRequest {
    #[serde(rename = "run_trials")]
    RunTrials {
        fight: FightSpec,
        team: Vec<MonInput>,
        seeds: Vec<i32>,
        #[serde(default)]
        trace: bool,
    },
    #[serde(rename = "xp_trials")]
    XpTrials {
        fight: FightSpec,
        team: Vec<MonInput>,
        seeds: Vec<i32>,
        #[serde(default)]
        trace: bool,
    },
    #[serde(rename = "score_teams")]
    ScoreTeams {
        fight: FightSpec,
        teams: Vec<Vec<MonInput>>,
        seed_start: i32,
        count: usize,
    },
    #[serde(rename = "recommend_pool")]
    RecommendPool {
        fight: FightSpec,
        rank: u8,
        /// Precise `(id, shiny)` bans — preferred by the offline UI.
        #[serde(default)]
        exclude: Vec<ExcludeKey>,
        /// Legacy: each id bans both shiny=false and shiny=true (no base expand).
        #[serde(default)]
        exclude_ids: Vec<i32>,
        #[serde(default = "default_pool_limit")]
        limit: usize,
    },
    #[serde(rename = "search_recommend")]
    SearchRecommend {
        fight: FightSpec,
        #[serde(default)]
        tier: SearchTier,
        #[serde(default)]
        exclude: Vec<ExcludeKey>,
        #[serde(default)]
        exclude_ids: Vec<i32>,
        #[serde(default)]
        rank_override: Option<u8>,
    },
    #[serde(rename = "search_box")]
    SearchBox {
        fight: FightSpec,
        #[serde(default)]
        box_mons: Vec<PoolEntry>,
        #[serde(default)]
        current_team: Vec<PoolEntry>,
        #[serde(default)]
        tier: SearchTier,
        #[serde(default)]
        force_max_level: bool,
        #[serde(default)]
        wb_used_uids: Vec<String>,
        #[serde(default = "default_wb_left")]
        wb_left: usize,
    },
    #[serde(rename = "search_target")]
    SearchTarget {
        fight: FightSpec,
        #[serde(default)]
        box_mons: Vec<PoolEntry>,
        #[serde(default)]
        tier: SearchTier,
    },
    #[serde(rename = "wb_shield")]
    WbShield {
        #[serde(default)]
        team: Vec<MonInput>,
        #[serde(default)]
        pool: Vec<MonInput>,
        #[serde(default)]
        used_uids: Vec<String>,
        #[serde(default = "default_wb_left")]
        left: usize,
        #[serde(default = "default_wb_boost")]
        boost: f64,
    },
    #[serde(rename = "candy_trials")]
    CandyTrials {
        fight: FightSpec,
        team: Vec<MonInput>,
        seeds: Vec<i32>,
    },
    #[serde(rename = "candy_floor_trials")]
    CandyFloorTrials {
        fight: FightSpec,
        team: Vec<MonInput>,
        floor: i32,
        seeds: Vec<i32>,
    },
    #[serde(rename = "underground_trials")]
    UndergroundTrials {
        fight: FightSpec,
        team: Vec<MonInput>,
        seeds: Vec<i32>,
    },
    /// Dump floor plan (foes/camps/ranks) for seed — no combat. For oracle parity.
    #[serde(rename = "underground_plan")]
    UndergroundPlan {
        fight: FightSpec,
        seed: i32,
    },
    #[serde(rename = "underground_floor_trials")]
    UndergroundFloorTrials {
        fight: FightSpec,
        team: Vec<MonInput>,
        floor: i32,
        seeds: Vec<i32>,
    },
    #[serde(rename = "search_under_multi")]
    SearchUnderMulti {
        fight: FightSpec,
        #[serde(default)]
        themes: Vec<String>,
        #[serde(default)]
        box_mons: Vec<PoolEntry>,
        #[serde(default)]
        tier: SearchTier,
        #[serde(default)]
        force_max_level: bool,
    },
    /// Full-dex underground recommend (probe+swap + depth MC). Not heuristic top-N.
    #[serde(rename = "search_under_recommend")]
    SearchUnderRecommend {
        fight: FightSpec,
        #[serde(default)]
        tier: SearchTier,
        #[serde(default)]
        exclude: Vec<ExcludeKey>,
        #[serde(default)]
        exclude_ids: Vec<i32>,
    },
    /// Full-dex candy recommend (probe+swap + depth MC).
    #[serde(rename = "search_candy_recommend")]
    SearchCandyRecommend {
        fight: FightSpec,
        #[serde(default)]
        tier: SearchTier,
        #[serde(default)]
        exclude: Vec<ExcludeKey>,
        #[serde(default)]
        exclude_ids: Vec<i32>,
    },
    #[serde(rename = "catalog")]
    Catalog,
    #[serde(rename = "pokemon_dict")]
    PokemonDict,
}

fn default_pool_limit() -> usize {
    64
}
fn default_wb_left() -> usize {
    3
}
fn default_wb_boost() -> f64 {
    1.0
}

#[derive(Serialize)]
struct RunTrialsResponse {
    trials: Vec<TrialResult>,
    wins: usize,
    total: usize,
    pct: f64,
    prog: f64,
}

#[derive(Serialize)]
struct XpTrialRow {
    seed: i32,
    xp: i64,
    steps: i32,
    win: bool,
    prog: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    trace: Vec<String>,
}

#[derive(Serialize)]
struct XpTrialsResponse {
    trials: Vec<XpTrialRow>,
    n: usize,
    avg_xp: f64,
    avg_steps: f64,
    win_rate: f64,
    xp_on_win: f64,
    xp_eff: f64,
}

#[derive(Serialize)]
struct RecommendPoolResponse {
    rank: u8,
    rank_cap: u8,
    pool: Vec<PoolEntry>,
    seeds: Vec<Vec<PoolEntry>>,
}

#[derive(Serialize)]
struct PokemonBrief<'a> {
    id: i32,
    num: i32,
    name: &'a str,
    types: Vec<&'a str>,
    is_mega: bool,
    is_legend: bool,
    is_art: bool,
    base_id: i32,
    being_id: i32,
    species_id: i32,
    bst: i32,
}

pub fn handle_json_request(gd: &GameData, req_json: &str) -> Result<String, String> {
    let req: ApiRequest =
        serde_json::from_str(req_json).map_err(|e| format!("bad request: {}", e))?;
    match req {
        ApiRequest::RunTrials {
            fight,
            team,
            seeds,
            trace,
        } => {
            let mut trials = Vec::with_capacity(seeds.len());
            let mut wins = 0usize;
            let mut prog_sum = 0.0_f64;
            for seed in seeds {
                let r = run_trial(&fight, &team, seed, gd, trace);
                if r.win {
                    wins += 1;
                }
                prog_sum += r.prog;
                trials.push(r);
            }
            let total = trials.len();
            let pct = if total > 0 {
                (wins as f64) / (total as f64)
            } else {
                0.0
            };
            let prog = if total > 0 {
                prog_sum / (total as f64)
            } else {
                0.0
            };
            serde_json::to_string(&RunTrialsResponse {
                trials,
                wins,
                total,
                pct,
                prog,
            })
            .map_err(|e| e.to_string())
        }
        ApiRequest::XpTrials {
            fight,
            team,
            seeds,
            trace,
        } => {
            let mut trials = Vec::with_capacity(seeds.len());
            let mut xp_sum = 0.0_f64;
            let mut step_sum = 0.0_f64;
            let mut wins = 0usize;
            let mut xp_win = 0.0_f64;
            for seed in seeds {
                let r = run_xp_trial(&fight, &team, seed, gd, trace);
                let xp = r.xp.unwrap_or(0);
                xp_sum += xp as f64;
                step_sum += (r.steps.max(1)) as f64;
                if r.win {
                    wins += 1;
                    xp_win += xp as f64;
                }
                trials.push(XpTrialRow {
                    seed: r.seed,
                    xp,
                    steps: r.steps,
                    win: r.win,
                    prog: r.prog,
                    error: r.error,
                    trace: r.trace,
                });
            }
            let n = trials.len();
            let avg_xp = if n > 0 { xp_sum / (n as f64) } else { 0.0 };
            let avg_steps = if n > 0 { step_sum / (n as f64) } else { 0.0 };
            let win_rate = if n > 0 { (wins as f64) / (n as f64) } else { 0.0 };
            let xp_on_win = if wins > 0 { xp_win / (wins as f64) } else { 0.0 };
            let xp_eff = avg_xp / avg_steps.max(1.0);
            serde_json::to_string(&XpTrialsResponse {
                trials,
                n,
                avg_xp,
                avg_steps,
                win_rate,
                xp_on_win,
                xp_eff,
            })
            .map_err(|e| e.to_string())
        }
        ApiRequest::ScoreTeams {
            fight,
            teams,
            seed_start,
            count,
        } => {
            let results: Vec<EvalStats> = teams
                .iter()
                .map(|t| eval_team_summary(&fight, t, seed_start, count, gd))
                .collect();
            serde_json::to_string(&results).map_err(|e| e.to_string())
        }
        ApiRequest::RecommendPool {
            fight,
            rank,
            exclude,
            exclude_ids,
            limit,
        } => {
            let mut pool = build_recommend_pool_ex(&fight, rank, &exclude, &exclude_ids, gd);
            let seeds = build_seed_teams(&fight, &pool, gd);
            pool.truncate(limit.max(12));
            serde_json::to_string(&RecommendPoolResponse {
                rank,
                rank_cap: rank_cap_for(&fight, gd),
                pool,
                seeds,
            })
            .map_err(|e| e.to_string())
        }
        ApiRequest::SearchRecommend {
            fight,
            tier,
            exclude,
            exclude_ids,
            rank_override,
        } => {
            let res = search_recommend_ex(&fight, tier, &exclude, &exclude_ids, rank_override, gd)
                .ok_or_else(|| "无可用候选阵容".to_string())?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        }
        ApiRequest::SearchBox {
            fight,
            box_mons,
            current_team,
            tier,
            force_max_level,
            wb_used_uids,
            wb_left,
        } => {
            let res = search_box(
                &fight,
                &box_mons,
                &current_team,
                tier,
                force_max_level,
                &wb_used_uids,
                wb_left,
                gd,
            );
            serde_json::to_string(&res).map_err(|e| e.to_string())
        }
        ApiRequest::SearchTarget {
            fight,
            box_mons,
            tier,
        } => {
            let res = search_target(&fight, &box_mons, tier, gd);
            serde_json::to_string(&res).map_err(|e| e.to_string())
        }
        ApiRequest::WbShield {
            team,
            pool,
            used_uids,
            left,
            boost,
        } => {
            if !team.is_empty() && pool.is_empty() {
                let exp = wb_plan(&team, boost, 0.5, gd);
                let lo = wb_plan(&team, boost, 0.0, gd);
                let hi = wb_plan(&team, boost, 1.0, gd);
                let out = serde_json::json!({
                    "dur": exp.dur,
                    "expected": exp.dmg,
                    "low": lo.dmg,
                    "high": hi.dmg,
                    "rows": exp.rows,
                });
                serde_json::to_string(&out).map_err(|e| e.to_string())
            } else {
                let res = wb_evaluate(&pool, &used_uids, left, boost, gd);
                serde_json::to_string(&res).map_err(|e| e.to_string())
            }
        }
        ApiRequest::CandyTrials { fight, team, seeds } => {
            let trials: Vec<_> = seeds
                .into_iter()
                .map(|s| run_candy_trial(&fight, &team, s, gd))
                .collect();
            let summary = summarize_candy_depth(trials);
            serde_json::to_string(&summary).map_err(|e| e.to_string())
        }
        ApiRequest::CandyFloorTrials {
            fight,
            team,
            floor,
            seeds,
        } => {
            let mut trials = Vec::with_capacity(seeds.len());
            let mut wins = 0usize;
            let mut prog_sum = 0.0_f64;
            for s in seeds {
                let r = run_candy_floor_trial(&fight, &team, floor, s, gd);
                if r.win {
                    wins += 1;
                }
                prog_sum += r.prog;
                trials.push(r);
            }
            let total = trials.len();
            let pct = if total > 0 {
                (wins as f64) / (total as f64)
            } else {
                0.0
            };
            let prog = if total > 0 {
                prog_sum / (total as f64)
            } else {
                0.0
            };
            serde_json::to_string(&RunTrialsResponse {
                trials,
                wins,
                total,
                pct,
                prog,
            })
            .map_err(|e| e.to_string())
        }
        ApiRequest::UndergroundTrials { fight, team, seeds } => {
            let start = fight.under_start.unwrap_or(1).max(1);
            let trials: Vec<_> = seeds
                .into_iter()
                .map(|s| run_under_trial(&fight, &team, s, gd))
                .collect();
            let summary = summarize_under_depth(trials, start, gd);
            serde_json::to_string(&summary).map_err(|e| e.to_string())
        }
        ApiRequest::UndergroundPlan { fight, seed } => {
            let dump = dump_under_plan(&fight, seed, gd);
            serde_json::to_string(&dump).map_err(|e| e.to_string())
        }
        ApiRequest::SearchUnderMulti {
            fight,
            themes,
            box_mons,
            tier,
            force_max_level,
        } => {
            let res = search_under_multi(&fight, &themes, &box_mons, tier, force_max_level, gd);
            serde_json::to_string(&res).map_err(|e| e.to_string())
        }
        ApiRequest::SearchUnderRecommend {
            fight,
            tier,
            exclude,
            exclude_ids,
        } => {
            let res = search_under_recommend(&fight, tier, &exclude, &exclude_ids, gd)
                .ok_or_else(|| "无可用地下通道推荐阵容".to_string())?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        }
        ApiRequest::SearchCandyRecommend {
            fight,
            tier,
            exclude,
            exclude_ids,
        } => {
            let res = search_candy_recommend(&fight, tier, &exclude, &exclude_ids, gd)
                .ok_or_else(|| "无可用糖果工厂推荐阵容".to_string())?;
            serde_json::to_string(&res).map_err(|e| e.to_string())
        }
        ApiRequest::UndergroundFloorTrials {
            fight,
            team,
            floor,
            seeds,
        } => {
            let mut trials = Vec::with_capacity(seeds.len());
            let mut wins = 0usize;
            let mut prog_sum = 0.0_f64;
            for s in seeds {
                let r = run_under_floor_trial(&fight, &team, floor, s, gd);
                if r.win {
                    wins += 1;
                }
                prog_sum += r.prog;
                trials.push(r);
            }
            let total = trials.len();
            let pct = if total > 0 {
                (wins as f64) / (total as f64)
            } else {
                0.0
            };
            let prog = if total > 0 {
                prog_sum / (total as f64)
            } else {
                0.0
            };
            serde_json::to_string(&RunTrialsResponse {
                trials,
                wins,
                total,
                pct,
                prog,
            })
            .map_err(|e| e.to_string())
        }
        ApiRequest::Catalog => serde_json::to_string(&gd.fights).map_err(|e| e.to_string()),
        ApiRequest::PokemonDict => {
            let list: Vec<PokemonBrief<'_>> = gd
                .pokemon
                .iter()
                .map(|p| {
                    let mut types = Vec::with_capacity(p.type_count as usize);
                    for i in 0..(p.type_count as usize) {
                        if let Some(tn) = gd.type_names.get(p.types[i] as usize) {
                            types.push(tn.as_str());
                        }
                    }
                    PokemonBrief {
                        id: p.id,
                        num: p.num,
                        name: &p.name,
                        types,
                        is_mega: p.is_mega,
                        is_legend: p.is_legend,
                        is_art: p.is_art,
                        base_id: p.base_id,
                        being_id: p.being_id,
                        species_id: p.species_id,
                        bst: p.bst,
                    }
                })
                .collect();
            serde_json::to_string(&list).map_err(|e| e.to_string())
        }
    }
}

#[wasm_bindgen]
pub fn call_json(req_json: &str) -> Result<String, JsValue> {
    let gd = GAME_DATA
        .get()
        .ok_or_else(|| JsValue::from_str("game_data not initialized"))?;
    handle_json_request(gd, req_json).map_err(|e| JsValue::from_str(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn load_gd() -> GameData {
        let mut p = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        p.pop();
        p.push("offline/data/game_data.json");
        let bytes = std::fs::read(&p).expect("offline/data/game_data.json must exist");
        GameData::from_json_bytes(&bytes).expect("parse game_data.json")
    }

    fn base_fight(key: &str, kind: &str, id: i32, foe: i32, reg: &str) -> FightSpec {
        FightSpec {
            key: key.to_string(),
            kind: kind.to_string(),
            id,
            foe,
            reg: reg.to_string(),
            tier: 0,
            chroma: 0,
            step: 0,
            ch: 0,
            from: 0,
            mch: None,
            weather: None,
            is_night: false,
            shiny: None,
            phase: None,
            raid_boss: None,
            raid_allies: vec![],
            candy_type: None,
            candy_day: None,
            candy_start: None,
            candy_max_floor: None,
            candy_dex_max: None,
            under_theme: None,
            under_start: None,
            under_best: None,
            under_dex_max: None,
            under_max_floor: None,
            under_force_max_level: None,
            wb_boost: None,
            casino_ok: None,
            shiny_bonuses: Default::default(),
            trainer_key: None,
            route_grind: false,
            track_xp: false,
            xp_region: None,
            xp_level_cap: None,
            xp_buff_mult: None,
            buddy_uid: None,
            buddy_ko: 0,
            wild_count: 0,
        }
    }

    #[test]
    fn loads_extracted_game_data_and_runs_smoke_trial() {
        let gd = load_gd();
        assert!(gd.pokemon.len() > 800);
        assert!(gd.moves.len() > 600);
        assert!(gd.legend_zones.contains_key(&150));

        let fight = base_fight("zone:150", "zone", 150, 150, "kanto");
        let team = vec![MonInput {
            uid: "m1".to_string(),
            id: 150,
            level: 100,
            xp: 0,
            rank: 0,
            shiny: false,
            taste: None,
            ban: vec![],
        }];
        let res = run_trial(&fight, &team, 1000, &gd, true);
        assert!(res.error.is_none(), "unexpected error: {:?}", res.error);
        assert!(res.steps > 0);
    }

    #[test]
    fn wb_shield_and_candy_smoke() {
        let gd = load_gd();
        let team = vec![
            MonInput { uid: "a1".into(), id: 150, level: 100, xp: 0, rank: 2, shiny: true, taste: None, ban: vec![] },
            MonInput { uid: "a2".into(), id: 384, level: 100, xp: 0, rank: 0, shiny: false, taste: None, ban: vec![] },
            MonInput { uid: "a3".into(), id: 445, level: 100, xp: 0, rank: 1, shiny: false, taste: None, ban: vec![] },
            MonInput { uid: "a4".into(), id: 248, level: 100, xp: 0, rank: 0, shiny: false, taste: None, ban: vec![] },
            MonInput { uid: "a5".into(), id: 149, level: 100, xp: 0, rank: 0, shiny: false, taste: None, ban: vec![] },
            MonInput { uid: "a6".into(), id: 376, level: 100, xp: 0, rank: 0, shiny: false, taste: None, ban: vec![] },
        ];
        let plan = wb_plan(&team, 1.0, 0.5, &gd);
        assert!(plan.dur >= 20.0 && plan.dur <= 80.0);
        assert!(plan.dmg > 10000);

        let mut cf = base_fight("candy:fire", "candy", 0, 0, "kanto");
        cf.candy_type = Some("fire".to_string());
        cf.candy_day = Some("2026-12-16".to_string());
        cf.candy_start = Some(1);
        cf.candy_max_floor = Some(40);
        cf.candy_dex_max = Some(493);
        let cr = run_candy_trial(&cf, &team, 1000, &gd);
        assert!(cr.error.is_none(), "candy err: {:?}", cr.error);
        assert!(cr.floor >= 1);
    }

    #[test]
    fn xp_trials_league_and_wild_smoke() {
        let gd = load_gd();
        // League chapter (Kanto ch 9: Lorelei)
        let mut f = base_fight("gym:9", "gym", 0, 0, "kanto");
        f.ch = 9;
        f.from = 9;
        f.xp_region = Some("kanto".to_string());
        let team = vec![
            MonInput { uid: "c1".into(), id: 150, level: 100, xp: 0, rank: 0, shiny: false, taste: None, ban: vec![] },
            MonInput { uid: "t1".into(), id: 25, level: 40, xp: 0, rank: 0, shiny: false, taste: None, ban: vec![] },
        ];
        let r = run_xp_trial(&f, &team, 200, &gd, false);
        assert!(r.error.is_none(), "league xp err: {:?}", r.error);
        assert!(r.win, "expected Lv.100 Mewtwo to carry ch 9");
        assert!(r.xp.unwrap_or(0) > 1000, "expected positive XP, got {:?}", r.xp);

        // Non-league wild grind chapter (Johto ch 20: Lake of Rage)
        let mut rw = base_fight("route:20", "gym", 0, 0, "johto");
        rw.ch = 20;
        rw.from = 20;
        rw.route_grind = true;
        rw.xp_region = Some("johto".to_string());
        let r2 = run_xp_trial(&rw, &team, 200, &gd, false);
        assert!(r2.error.is_none(), "wild route xp err: {:?}", r2.error);
        assert!(r2.xp.unwrap_or(0) > 0, "expected positive wild route XP, got {:?}", r2.xp);
    }

    #[test]
    fn shiny_mega_uses_base_species_region() {
        use crate::stats::{shiny_stat, Mon, StatContext};
        let gd = load_gd();
        let mut ctx = StatContext::default();
        ctx.shiny_bonus_by_region.insert("kanto".into(), 0.08);
        ctx.shiny_bonus_by_region.insert("kalos".into(), 0.0);
        let mega = Mon::new_ally("mega".into(), 70031, 100, 5, true, None, vec![]);
        let base = Mon::new_ally("base".into(), 3, 100, 5, true, None, vec![]);
        assert!((shiny_stat(&mega, &ctx, &gd) - 0.08).abs() < 1e-9);
        assert!((shiny_stat(&base, &ctx, &gd) - 0.08).abs() < 1e-9);
        let foe = Mon::new_foe("foe".into(), 70031, 100, true);
        assert!((shiny_stat(&foe, &ctx, &gd) - gd.cfg.shiny_stat_bonus).abs() < 1e-9);
    }

    #[test]
    fn recommend_smoke_fast_tier() {
        let gd = load_gd();
        let fight = base_fight("zone:150", "zone", 150, 150, "kanto");
        let rec = search_recommend_ex(&fight, SearchTier::Parity, &[], &[], Some(0), &gd)
            .expect("recommend should return a team");
        assert_eq!(rec.team.len(), 6);
        assert_eq!(rec.stats.n, 60);
        assert!(rec.stats.rate > 0.5, "expected winning team for zone:150, got {}", rec.stats.rate);
    }
}
