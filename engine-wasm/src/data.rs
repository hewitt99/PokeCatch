//! Deserialized static game tables (`game_data.json`) with compact numeric indices
//! for allocation-free hot battle loops.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const NUM_TYPES: usize = 18;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum MoveCat {
    Phys = 0,
    Spec = 1,
    Status = 2,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum StatusKind {
    None = 0,
    Burn = 1,
    Poison = 2,
    Freeze = 3,
    Paralysis = 4,
    Sleep = 5,
    Confusion = 6,
    Tri = 7,
}

impl StatusKind {
    pub fn from_str(s: &str) -> Self {
        match s {
            "burn" => Self::Burn,
            "poison" => Self::Poison,
            "freeze" => Self::Freeze,
            "paralysis" => Self::Paralysis,
            "sleep" => Self::Sleep,
            "confusion" => Self::Confusion,
            "tri" => Self::Tri,
            _ => Self::None,
        }
    }

    pub fn is_resist_tracked(self, cfg: &StatusResistCfg) -> bool {
        match self {
            Self::Sleep => cfg.on_sleep,
            Self::Freeze => cfg.on_freeze,
            Self::Paralysis => cfg.on_paralysis,
            Self::Burn => cfg.on_burn,
            Self::Poison => cfg.on_poison,
            Self::Confusion => cfg.on_confusion,
            _ => false,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub struct BaseStats {
    pub hp: i32,
    pub atk: i32,
    pub def: i32,
    pub spa: i32,
    pub spd: i32,
    pub spe: i32,
}

/// Shared `being_id` / `species_id` sentinel matching game `"mega"` (one Mega per team).
pub const MEGA_GROUP_ID: i32 = -1;

fn parse_identity_id(
    val: &serde_json::Value,
    fallback: i32,
    intern: &mut HashMap<String, i32>,
    next_neg: &mut i32,
) -> i32 {
    if let Some(n) = val.as_i64() {
        return n as i32;
    }
    if let Some(s) = val.as_str() {
        if s == "mega" {
            return MEGA_GROUP_ID;
        }
        if let Some(&existing) = intern.get(s) {
            return existing;
        }
        let assigned = *next_neg;
        *next_neg -= 1;
        intern.insert(s.to_string(), assigned);
        return assigned;
    }
    fallback
}

#[derive(Clone, Debug)]
pub struct PokemonEntry {
    pub id: i32,
    pub num: i32,
    pub name: String,
    pub types: [u8; 2],
    pub type_count: u8,
    pub stats: BaseStats,
    pub bst: i32,
    pub legendary: bool,
    pub mythical: bool,
    pub baby: bool,
    pub is_legend: bool,
    pub is_mega: bool,
    pub is_art: bool,
    pub mega_key: Option<String>,
    pub mega_stone_tier: u8,
    pub is_raid_capture: bool,
    pub base_id: i32,
    pub being_id: i32,
    pub species_id: i32,
    pub single_group: Option<String>,
    pub region: Option<String>,
    pub capture_rate: i32,
    /// `(unlock_level, move_idx)` sorted by level ascending, exact order of `Game.DEX[id].learnAll`.
    pub learn_all: Vec<(i32, u16)>,
}

impl PokemonEntry {
    #[inline]
    pub fn has_type(&self, ty: u8) -> bool {
        self.types[0] == ty || (self.type_count > 1 && self.types[1] == ty)
    }

    #[inline]
    pub fn type_slice(&self) -> &[u8] {
        &self.types[..(self.type_count as usize)]
    }
}

#[derive(Clone, Debug)]
pub enum MultiHitSpec {
    None,
    Fixed(u8),
    TwoToFive,
    Powers(Vec<f64>),
}

#[derive(Clone, Debug)]
pub struct MoveEntry {
    pub key: String,
    pub ty: u8,
    pub cat: MoveCat,
    pub raw_power: f64,
    pub raw_acc: f64,
    pub blacklisted: bool,
    pub override_power: Option<f64>,
    pub signature_power: Option<f64>,
    pub multi_hit: MultiHitSpec,
    pub drain: f64,
    /// Status move / secondary effect: `(kind, raw_chance, capped_chance)`
    pub status_effect: Option<(StatusKind, f64, f64)>,
    pub status_cap: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct Knobs {
    pub hp: f64,
    pub power: f64,
}

#[derive(Clone, Debug)]
pub struct WildPoolEntry {
    pub id: i32,
    pub min: i32,
    pub max: i32,
    pub w: f64,
}

#[derive(Clone, Debug)]
pub struct LegendZoneEntry {
    pub id: i32,
    pub zone: String,
    pub region: String,
    pub level: i32,
    pub boss: Option<i32>,
    pub forms: Vec<i32>,
    pub dex_max: i32,
    pub bg: Option<String>,
    pub weather: Option<Option<String>>, // Some(None) => explicit clear weather
    pub burst: Option<u16>,
    pub counter: Option<u16>,
    pub wb: bool,
    pub mega: bool,
    pub roam: bool,
    pub no_elite: bool,
    pub chroma_of: Option<i32>,
    pub knobs: HashMap<i32, Knobs>,
    pub elite_knobs: HashMap<(i32, u8, bool), Knobs>,
    pub wild_pool: Vec<WildPoolEntry>,
    pub wild_pool_day: Vec<WildPoolEntry>,
    pub wild_pool_night: Vec<WildPoolEntry>,
}

#[derive(Clone, Debug)]
pub struct MegaChapterEntry {
    pub key: String,
    pub mega: i32,
    pub reg: String,
    pub ch: i32,
    pub zone_id: i32,
    pub when: Option<String>,
    pub trainer: Option<String>,
    pub shiny: bool,
    pub foe_id: i32,
    pub foe_level: i32,
    pub foe_shiny: bool,
    pub knobs: Knobs,
}

#[derive(Clone, Debug)]
pub struct GymSpec {
    pub leader: String,
    pub double: bool,
    pub power: f64,
    pub team: Vec<(i32, i32)>,
}

#[derive(Clone, Debug)]
pub struct TrainerSpec {
    pub name: String,
    pub team: Vec<(i32, i32, u8)>,
    pub power: Option<f64>,
    pub gym_trainer: bool,
    pub league: bool,
    pub rank: u8,
    pub stat_mult: f64,
}

#[derive(Clone, Debug)]
pub struct StoryNodeSpec {
    pub kind: String, // "heal" | "gym" | "trainer" | "static" | "wild"
    pub name: String,
    pub bg: Option<String>,
    pub ch: i32,
    pub indoor: bool,
    pub weather: Option<Option<String>>,
    pub chapter_boss: bool,
    pub gym: Option<GymSpec>,
    pub trainer: Option<TrainerSpec>,
    pub static_foe: Option<(i32, i32, bool, Option<f64>)>,
}

#[derive(Clone, Debug)]
pub struct LeagueChapterEntry {
    pub ch: i32,
    pub reg: String,
    pub has_heal: bool,
    pub gym_day: Option<GymSpec>,
    pub gym_night: Option<GymSpec>,
    pub story_nodes_day: Vec<StoryNodeSpec>,
    pub story_nodes_night: Vec<StoryNodeSpec>,
}

#[derive(Clone, Debug)]
pub struct ClassPoolSpec {
    pub f: bool,
    pub duo: bool,
    pub pool: Vec<WildPoolEntry>,
}

#[derive(Clone, Debug)]
pub struct GymTrainerGenSpec {
    pub power: Option<f64>,
    pub has_lv: bool,
    pub dex: Option<(i32, i32)>,
    pub class_pools: Vec<ClassPoolSpec>,
}

#[derive(Clone, Debug)]
pub struct StoryStepSpec {
    pub kind: String, // "route" | "heal" | "trainer" | "static" | "gym"
    pub name: String,
    pub bg: Option<String>,
    pub indoor: bool,
    pub weather: Option<Option<String>>,
    pub wild: usize,
    pub trainers: usize,
    pub tsize: Option<(i32, i32)>,
    pub item: bool,
    pub candy: Option<String>,
    pub quest_find_p: Option<f64>,
    pub has_lv: bool,
    pub dex: Option<(i32, i32)>,
    pub wild_pool: Vec<WildPoolEntry>,
    pub class_pools: Vec<ClassPoolSpec>,
    pub has_phenom: bool,
    pub chapter_boss: bool,
    pub chance: Option<f64>,
    pub once: Option<String>,
    pub trainer: Option<TrainerSpec>,
    pub static_foe: Option<(i32, i32, bool, Option<f64>)>,
    pub gym_trainers: Vec<GymTrainerGenSpec>,
    pub gym: Option<GymSpec>,
}

#[derive(Clone, Debug)]
pub struct StoryChapterEntry {
    pub ch: i32,
    pub reg: String,
    pub ace: i32,
    pub first_chapter: i32,
    pub mythical: Option<(i32, i32)>,
    pub steps_day: Vec<StoryStepSpec>,
    pub steps_night: Vec<StoryStepSpec>,
}

#[derive(Clone, Debug)]
pub struct XpGrowthSegment {
    pub from: i32,
    pub step: f64,
}

#[derive(Clone, Debug)]
pub struct XpConfig {
    pub chapter_time_ratio: f64,
    pub xp_low_below: i32,
    pub xp_low_max: f64,
    pub xp_wins_per_level: f64,
    pub xp_growth_from: i32,
    pub xp_scale: f64,
    pub xp_growth_extra: f64,
    pub xp_base_ref: f64,
    pub xp_active_bonus: f64,
    pub buddy_xp_mult: f64,
    pub offline_xp_mult: f64,
    pub rank_xp: f64,
    pub candy_level_share: f64,
    pub buddy_kos: Vec<i32>,
    pub buddy_ramp_level: i32,
    pub region_xp: HashMap<String, f64>,
    pub league_trainer_xp: HashMap<String, f64>,
    pub growth_segments: Vec<XpGrowthSegment>,
    pub stage_odds: Vec<f64>,
    pub trainer_level_bonus: [i32; 2],
    pub trainer_evolved_chance: f64,
    pub trainer_item_evo_level: i32,
    pub item_event_chance: f64,
    pub night_sleep: f64,
    pub mew_chance: f64,
    pub level_cap_margin: i32,
    pub phenom_chance: [f64; 2],
    pub phenom_item: f64,
    pub diurnal_ids: HashSet<i32>,
    pub rarity_tiers: HashMap<i32, usize>,
}

#[derive(Clone, Debug)]
pub struct RegionEntry {
    pub key: String,
    pub name: String,
    pub open: bool,
    pub dex: Option<(i32, i32)>,
    pub league_chapters: Vec<i32>,
    pub first_chapter: i32,
}

#[derive(Clone, Debug)]
pub struct EvoEdge {
    pub to: i32,
    pub level: Option<i32>,
}

#[derive(Clone, Debug)]
pub struct StatusResistCfg {
    pub step: f64,
    pub floor: f64,
    pub edge_lands: usize,
    pub on_sleep: bool,
    pub on_freeze: bool,
    pub on_paralysis: bool,
    pub on_burn: bool,
    pub on_poison: bool,
    pub on_confusion: bool,
}

#[derive(Clone, Debug)]
pub struct BattleConfig {
    pub max_level: i32,
    pub team_size: usize,
    pub hp_level_max: f64,
    pub hp_level_scale: f64,
    pub hp_boost: f64,
    pub level_gap: f64,
    pub crit_chance: f64,
    pub crit_mult: f64,
    pub type_eff_min: f64,
    pub type_eff_max: f64,
    pub gym_damage: f64,
    pub gym_hp_mult: f64,
    pub gym_team_exp: f64,
    pub gym_trainer_damage: f64,
    pub enemy_damage_wild: f64,
    pub enemy_damage_trainer: f64,
    pub enemy_damage_static: f64,
    pub enemy_hp_per_ally: f64,
    pub boss_zone_total: f64,
    pub stall_rounds: i32,
    pub max_rounds: i32,
    pub status_move_chance: f64,
    pub thaw_chance: f64,
    pub full_para_chance: f64,
    pub confusion_self_hit: f64,
    pub acc_curve: [f64; 3],
    pub double_chance: f64,
    pub triple_chance: f64,
    pub triple_regions: Vec<String>,
    pub shiny_stat_bonus: f64,
    pub shiny_dex_on: bool,
    pub shiny_dex_max: f64,
    pub shiny_dex_steps: usize,
    pub rank_max: u8,
    pub rank_stat: f64,
    pub taste_max: f64,
    pub taste_cap: f64,
    pub taste_lin: f64,
    pub taste_dis0: f64,
    pub legend_wild_count: usize,
    pub legend_wild_lv: [i32; 2],
    pub legend_hp: f64,
    pub legend_power: f64,
    pub legend_counter: f64,
    pub legend_rage: i32,
    pub legend_burst: f64,
    pub legend_aura: f64,
    pub elite_over: f64,
    pub elite_legends: usize,
    pub elite_tiers: Vec<u8>,
    pub elite_hurt: HashMap<u8, f64>,
    pub elite_resist: HashMap<u8, f64>,
    pub elite_league_power: HashMap<u8, f64>,
    pub boss_hurt: f64,
    pub boss_dot_turns: i32,
    pub boss_lock_max: i32,
    pub boss_lock_cd: i32,
    pub boss_para_block: f64,
    pub boss_fade_sleep: Vec<i32>,
    pub boss_fade_freeze: Vec<i32>,
    pub boss_fade_para: Vec<i32>,
    pub status_dot_turns: i32,
    pub status_para_turns: i32,
    pub status_stat_burn: f64,
    pub status_stat_poison: f64,
    pub status_stat_sleep: f64,
    pub status_stat_freeze: f64,
    pub status_resist: StatusResistCfg,
    pub status_sure: f64,
    pub status_team: Vec<f64>,
    pub status_para_cost: f64,
    pub multi_hit_odds: Vec<f64>,
    pub trainer_item_evo_level: i32,
    pub weather_damage: HashMap<String, [f64; NUM_TYPES]>,
    pub night_damage: [f64; NUM_TYPES],
    pub raid_level: i32,
    pub raid_mine: usize,
    pub raid_allies: usize,
    pub raid_boss_hp: f64,
    pub raid_boss_power: f64,
    pub raid_boss_bst_ref: f64,
    pub raid_boss_hp_exp: f64,
    pub raid_boss_power_exp: f64,
    pub raid_boss_adj: HashMap<i32, f64>,
    pub raid_weather_boost: f64,
    pub wb_team: usize,
    pub wb_run_s: f64,
    pub wb_ref: f64,
    pub wb_run_exp: f64,
    pub wb_min_s: f64,
    pub wb_max_s: f64,
    pub wb_dps: f64,
    pub wb_spread: f64,
    pub candy_team: usize,
    pub candy_size: usize,
    pub candy_curve: Vec<(i32, f64)>,
    pub candy_rank_from: i32,
    pub candy_rank_every: i32,
    pub candy_over_after: f64,
    pub candy_camp: i32,
    pub candy_step: i32,
}

#[derive(Clone, Debug)]
pub struct UnderTheme {
    pub key: String,
    pub name: String,
    pub types: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct UnderConfig {
    pub team: usize,
    pub lv0: i32,
    pub step: f64,
    pub floors: i32,
    pub camp: f64,
    pub guard_every: i32,
    pub guard_mult: f64,
    pub guard_pool: usize,
    pub over: f64,
    pub deep_from: i32,
    pub deep_over: f64,
    pub deep2_from: i32,
    pub deep2_over: f64,
    pub foe_ranks_from: i32,
    pub foe_ranks_every: i32,
    pub foe_ranks_after: f64,
    pub rank_max: u8,
    pub extra_from: i32,
    pub extra_to: i32,
    pub extra_max: f64,
    pub loot_mult: f64,
    pub wall_rolls: i32,
    pub guard_rolls: i32,
    pub bands: Vec<i32>,
    /// Per loot item: (kind geode tier or -1, guard_only, weights[band])
    pub geode_items: Vec<(u8, bool, Vec<f64>)>,
    pub other_wall_w: Vec<f64>,
    pub other_guard_w: Vec<f64>,
    pub start_floors: Vec<i32>,
    pub start_bonus: std::collections::HashMap<i32, f64>,
    pub themes: Vec<UnderTheme>,
}

impl UnderConfig {
    pub fn band_of(&self, floor: i32) -> usize {
        let mut b = 0usize;
        for (i, &th) in self.bands.iter().enumerate() {
            if floor >= th {
                b = i;
            }
        }
        b
    }

    /// Returns ([geode0..4 weights], total weight) for wall or guard rolls.
    pub fn geode_weights(&self, band: usize, guard: bool) -> ([f64; 5], f64) {
        let mut geo = [0.0; 5];
        // Wall: all items with w>0; Guard: only guard:true items
        let mut sum = if guard {
            self.other_guard_w.get(band).copied().unwrap_or(0.0)
        } else {
            self.other_wall_w.get(band).copied().unwrap_or(0.0)
        };
        for (tier, guard_only, ws) in &self.geode_items {
            if guard && !*guard_only {
                continue;
            }
            let w = ws.get(band).copied().unwrap_or(0.0);
            if w > 0.0 {
                geo[*tier as usize] = w;
                sum += w;
            }
        }
        (geo, sum)
    }
}

impl Default for UnderConfig {
    fn default() -> Self {
        Self {
            team: 3,
            lv0: 30,
            step: 0.7,
            floors: 1000,
            camp: 0.17,
            guard_every: 10,
            guard_mult: 2.0,
            guard_pool: 10,
            over: 0.007,
            deep_from: 200,
            deep_over: 0.002,
            deep2_from: 250,
            deep2_over: 0.003,
            foe_ranks_from: 100,
            foe_ranks_every: 50,
            foe_ranks_after: 0.01,
            rank_max: 5,
            extra_from: 250,
            extra_to: 400,
            extra_max: 2.0,
            loot_mult: 1.2,
            wall_rolls: 2,
            guard_rolls: 2,
            bands: vec![1, 25, 50, 75, 100, 150, 200],
            geode_items: Vec::new(),
            other_wall_w: vec![0.0; 7],
            other_guard_w: vec![0.0; 7],
            start_floors: vec![25, 50, 75, 100, 150],
            start_bonus: std::collections::HashMap::new(),
            themes: Vec::new(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct GameData {
    pub file: String,
    pub sha256: String,
    pub build: Option<String>,
    pub fo: [u32; 4],
    pub type_names: Vec<String>,
    pub type_by_name: HashMap<String, u8>,
    pub type_chart: [f64; NUM_TYPES * NUM_TYPES],
    pub cfg: BattleConfig,
    pub pokemon: Vec<PokemonEntry>,
    pub poke_by_id: HashMap<i32, usize>,
    pub moves: Vec<MoveEntry>,
    pub move_by_key: HashMap<String, u16>,
    pub struggle_idx: u16,
    pub evolutions: HashMap<i32, Vec<EvoEdge>>,
    pub prevo: HashMap<i32, i32>,
    pub legend_zones: HashMap<i32, LegendZoneEntry>,
    pub mega_chapters: HashMap<String, MegaChapterEntry>,
    pub mega_chapters_by_zone: HashMap<i32, String>,
    pub regions: Vec<RegionEntry>,
    pub region_by_key: HashMap<String, usize>,
    pub league_chapters: HashMap<i32, LeagueChapterEntry>,
    pub story_chapters: HashMap<i32, StoryChapterEntry>,
    pub base_exp: HashMap<i32, f64>,
    pub xp_cfg: XpConfig,
    pub mega_gems: Vec<serde_json::Value>,
    pub team_apart_rules: Vec<(i32, Vec<i32>)>,
    pub fights: Vec<serde_json::Value>,
    pub fight_by_key: HashMap<String, serde_json::Value>,
    pub candy_types: Vec<String>,
    pub raid_places: HashMap<String, Option<String>>,
    pub mega_by_base: HashMap<i32, Vec<i32>>,
    pub candy_trainer_classes: Vec<(bool, bool)>, // (is_female, is_duo)
    pub trainer_names_len: usize,
    pub trainer_names_f_len: usize,
    pub under: UnderConfig,
}

impl GameData {
    pub fn from_json_bytes(bytes: &[u8]) -> Result<Self, String> {
        let root: serde_json::Value =
            serde_json::from_slice(bytes).map_err(|e| format!("JSON parse error: {}", e))?;

        let meta = &root["meta"];
        let file = meta["file"].as_str().unwrap_or("").to_string();
        let sha256 = meta["sha256"].as_str().unwrap_or("").to_string();
        let build = meta["build"].as_str().map(|s| s.to_string());
        let fo_arr = meta["fo"]
            .as_array()
            .ok_or_else(|| "meta.fo missing".to_string())?;
        if fo_arr.len() != 4 {
            return Err("meta.fo must have 4 elements".to_string());
        }
        let fo = [
            fo_arr[0].as_u64().unwrap_or(0) as u32,
            fo_arr[1].as_u64().unwrap_or(0) as u32,
            fo_arr[2].as_u64().unwrap_or(0) as u32,
            fo_arr[3].as_u64().unwrap_or(0) as u32,
        ];

        // Types
        let type_names: Vec<String> = root["types"]
            .as_array()
            .ok_or_else(|| "types missing".to_string())?
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        if type_names.len() > NUM_TYPES {
            return Err(format!("Too many types: {}", type_names.len()));
        }
        let mut type_by_name = HashMap::new();
        for (idx, name) in type_names.iter().enumerate() {
            type_by_name.insert(name.clone(), idx as u8);
        }

        let mut type_chart = [1.0_f64; NUM_TYPES * NUM_TYPES];
        if let Some(chart_obj) = root["type_chart"].as_object() {
            for (atk_name, row) in chart_obj {
                if let (Some(&ai), Some(row_obj)) = (type_by_name.get(atk_name), row.as_object()) {
                    for (def_name, val) in row_obj {
                        if let (Some(&di), Some(m)) = (type_by_name.get(def_name), val.as_f64()) {
                            type_chart[(ai as usize) * NUM_TYPES + (di as usize)] = m;
                        }
                    }
                }
            }
        }

        // Config
        let c = &root["config"];
        let blacklist: HashSet<String> = c["MOVE_BLACKLIST"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();

        let status_obj = &root["status"];
        let sig_set: HashSet<String> = status_obj["signature"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        let cap_status = status_obj["caps"]["status"].as_f64().unwrap_or(75.0);
        let cap_damaging = status_obj["caps"]["damaging"].as_f64().unwrap_or(30.0);
        let cap_sig = status_obj["caps"]["signature"].as_f64().unwrap_or(75.0);

        // Moves
        let mut moves = Vec::new();
        let mut move_by_key = HashMap::new();
        let moves_obj = root["moves"]
            .as_object()
            .ok_or_else(|| "moves missing".to_string())?;
        let mut move_keys: Vec<&String> = moves_obj.keys().collect();
        move_keys.sort();
        for key in move_keys {
            let mv = &moves_obj[key];
            let ty = *type_by_name.get(mv["type"].as_str().unwrap_or("normal")).unwrap_or(&0);
            let cat = match mv["cat"].as_str().unwrap_or("phys") {
                "phys" => MoveCat::Phys,
                "spec" => MoveCat::Spec,
                _ => MoveCat::Status,
            };
            let raw_power = mv["power"].as_f64().unwrap_or(0.0);
            let raw_acc = mv["acc"].as_f64().unwrap_or(100.0);
            let override_power = c["MOVE_POWER_OVERRIDES"][key].as_f64();
            let signature_power = c["SIGNATURE_POWER"][key].as_f64();
            let multi_hit = match &c["MULTI_HIT"][key] {
                serde_json::Value::String(s) if s == "2-5" => MultiHitSpec::TwoToFive,
                serde_json::Value::Number(n) => {
                    MultiHitSpec::Fixed(n.as_u64().unwrap_or(1) as u8)
                }
                serde_json::Value::Array(arr) => {
                    MultiHitSpec::Powers(arr.iter().filter_map(|v| v.as_f64()).collect())
                }
                _ => MultiHitSpec::None,
            };
            let drain = c["DRAIN"][key].as_f64().unwrap_or(0.0);
            let status_cap = if sig_set.contains(key) {
                cap_sig
            } else if raw_power > 0.0 {
                cap_damaging
            } else {
                cap_status
            };
            let status_effect = status_obj["moves"][key].as_array().and_then(|arr| {
                let kind = StatusKind::from_str(arr.first()?.as_str()?);
                let raw_ch = arr.get(1)?.as_f64()?;
                Some((kind, raw_ch, raw_ch.min(status_cap)))
            });

            let idx = moves.len() as u16;
            move_by_key.insert(key.clone(), idx);
            moves.push(MoveEntry {
                key: key.clone(),
                ty,
                cat,
                raw_power,
                raw_acc,
                blacklisted: blacklist.contains(key),
                override_power,
                signature_power,
                multi_hit,
                drain,
                status_effect,
                status_cap,
            });
        }
        let struggle_idx = *move_by_key
            .get("struggle")
            .ok_or_else(|| "move 'struggle' missing".to_string())?;

        // Pokemon
        let mut pokemon = Vec::new();
        let mut poke_by_id = HashMap::new();
        let mut being_intern: HashMap<String, i32> = HashMap::new();
        let mut species_intern: HashMap<String, i32> = HashMap::new();
        let mut next_being_neg = MEGA_GROUP_ID - 1;
        let mut next_species_neg = MEGA_GROUP_ID - 1;
        let poke_arr = root["pokemon"]
            .as_array()
            .ok_or_else(|| "pokemon missing".to_string())?;
        for p in poke_arr {
            let id = p["id"].as_i64().unwrap_or(0) as i32;
            let num = p["num"].as_i64().unwrap_or(id as i64) as i32;
            let name = p["name"].as_str().unwrap_or("").to_string();
            let mut types_arr = [0u8; 2];
            let mut type_count = 0u8;
            if let Some(tlist) = p["types"].as_array() {
                for tval in tlist.iter().take(2) {
                    if let Some(tname) = tval.as_str() {
                        if let Some(&ti) = type_by_name.get(tname) {
                            types_arr[type_count as usize] = ti;
                            type_count += 1;
                        }
                    }
                }
            }
            let st = &p["stats"];
            let stats = BaseStats {
                hp: st["hp"].as_i64().unwrap_or(50) as i32,
                atk: st["atk"].as_i64().unwrap_or(50) as i32,
                def: st["def"].as_i64().unwrap_or(50) as i32,
                spa: st["spa"].as_i64().unwrap_or(50) as i32,
                spd: st["spd"].as_i64().unwrap_or(50) as i32,
                spe: st["spe"].as_i64().unwrap_or(50) as i32,
            };
            let bst = stats.hp + stats.atk + stats.def + stats.spa + stats.spd + stats.spe;
            let mut learn_all = Vec::new();
            if let Some(la) = p["learn_all"].as_array() {
                for item in la {
                    if let Some(pair) = item.as_array() {
                        let lv = pair.first().and_then(|v| v.as_i64()).unwrap_or(1) as i32;
                        if let Some(mkey) = pair.get(1).and_then(|v| v.as_str()) {
                            if let Some(&midx) = move_by_key.get(mkey) {
                                learn_all.push((lv, midx));
                            }
                        }
                    }
                }
            }
            let idx = pokemon.len();
            poke_by_id.insert(id, idx);
            pokemon.push(PokemonEntry {
                id,
                num,
                name,
                types: types_arr,
                type_count,
                stats,
                bst,
                legendary: p["legendary"].as_bool().unwrap_or(false),
                mythical: p["mythical"].as_bool().unwrap_or(false),
                baby: p["baby"].as_bool().unwrap_or(false),
                is_legend: p["is_legend"].as_bool().unwrap_or(false),
                is_mega: p["is_mega"].as_bool().unwrap_or(false),
                is_art: p["is_art"].as_bool().unwrap_or(false),
                mega_key: p["mega_key"].as_str().map(|s| s.to_string()),
                mega_stone_tier: p["mega_stone_tier"].as_u64().unwrap_or(0) as u8,
                is_raid_capture: p["is_raid_capture"].as_bool().unwrap_or(false),
                base_id: p["base_id"].as_i64().unwrap_or(id as i64) as i32,
                being_id: parse_identity_id(&p["being_id"], id, &mut being_intern, &mut next_being_neg),
                species_id: parse_identity_id(&p["species_id"], id, &mut species_intern, &mut next_species_neg),
                single_group: p["single_group"]
                    .as_str()
                    .map(|s| s.to_string())
                    .or_else(|| p["single_group"].as_i64().map(|n| n.to_string())),
                region: p["region"].as_str().map(|s| s.to_string()),
                capture_rate: p["capture_rate"].as_i64().unwrap_or(45) as i32,
                learn_all,
            });
        }

        // Parse BattleConfig
        let cfg = parse_battle_config(c, &type_by_name);
        let under = parse_under_config(c, &type_by_name);

        // Evolutions
        let mut evolutions: HashMap<i32, Vec<EvoEdge>> = HashMap::new();
        if let Some(ev_obj) = root["evolutions"].as_object() {
            for (k, v) in ev_obj {
                if let (Ok(from_id), Some(arr)) = (k.parse::<i32>(), v.as_array()) {
                    let edges = arr
                        .iter()
                        .filter_map(|e| {
                            let to = e["to"].as_i64()? as i32;
                            let level = e["level"].as_i64().map(|l| l as i32);
                            Some(EvoEdge { to, level })
                        })
                        .collect();
                    evolutions.insert(from_id, edges);
                }
            }
        }

        // LegendZones
        let mut legend_zones = HashMap::new();
        if let Some(lz_arr) = root["legend_zones"].as_array() {
            for z in lz_arr {
                let id = z["id"].as_i64().unwrap_or(0) as i32;
                let mut knobs = HashMap::new();
                if let Some(ko) = z["knobs"].as_object() {
                    for (fk, kv) in ko {
                        if let Ok(fid) = fk.parse::<i32>() {
                            knobs.insert(
                                fid,
                                Knobs {
                                    hp: kv["hp"].as_f64().unwrap_or(cfg.legend_hp),
                                    power: kv["power"].as_f64().unwrap_or(cfg.legend_power),
                                },
                            );
                        }
                    }
                }
                let mut elite_knobs = HashMap::new();
                if let Some(eko) = z["elite_knobs"].as_object() {
                    for (fk, tiers_v) in eko {
                        if let (Ok(fid), Some(to)) = (fk.parse::<i32>(), tiers_v.as_object()) {
                            for (tk, kv) in to {
                                let parts: Vec<&str> = tk.split(':').collect();
                                if parts.len() == 2 {
                                    if let Ok(tier) = parts[0].parse::<u8>() {
                                        let chroma = parts[1] == "1";
                                        elite_knobs.insert(
                                            (fid, tier, chroma),
                                            Knobs {
                                                hp: kv["hp"].as_f64().unwrap_or(6.0),
                                                power: kv["power"].as_f64().unwrap_or(1.0),
                                            },
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                let parse_pool = |v: &serde_json::Value| -> Vec<WildPoolEntry> {
                    v.as_array()
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|e| {
                                    Some(WildPoolEntry {
                                        id: e["id"].as_i64()? as i32,
                                        min: e["min"].as_i64()? as i32,
                                        max: e["max"].as_i64()? as i32,
                                        w: e["w"].as_f64().unwrap_or(1.0),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default()
                };
                let wild_pool = parse_pool(&z["wild_pool"]);
                let wild_pool_day = if z["wild_pool_day"].is_array() {
                    parse_pool(&z["wild_pool_day"])
                } else {
                    wild_pool.clone()
                };
                let wild_pool_night = if z["wild_pool_night"].is_array() {
                    parse_pool(&z["wild_pool_night"])
                } else {
                    wild_pool.clone()
                };
                let weather = if z.get("weather").is_some() {
                    Some(z["weather"].as_str().map(|s| s.to_string()))
                } else {
                    None
                };
                let burst = z["burst"]
                    .as_str()
                    .and_then(|k| move_by_key.get(k).copied());
                let counter = z["counter"]
                    .as_str()
                    .and_then(|k| move_by_key.get(k).copied());
                let dex_max = z["dex"]
                    .as_array()
                    .and_then(|a| a.get(1))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(9999) as i32;
                legend_zones.insert(
                    id,
                    LegendZoneEntry {
                        id,
                        zone: z["zone"].as_str().unwrap_or("").to_string(),
                        region: z["region"].as_str().unwrap_or("").to_string(),
                        level: z["level"].as_i64().unwrap_or(cfg.max_level as i64) as i32,
                        boss: z["boss"].as_i64().map(|v| v as i32),
                        forms: z["forms"]
                            .as_array()
                            .map(|a| a.iter().filter_map(|v| v.as_i64().map(|x| x as i32)).collect())
                            .unwrap_or_default(),
                        dex_max,
                        bg: z["bg"].as_str().map(|s| s.to_string()),
                        weather,
                        burst,
                        counter,
                        wb: z["wb"].as_bool().unwrap_or(false),
                        mega: z["mega"].as_bool().unwrap_or(false),
                        roam: z["roam"].as_bool().unwrap_or(false),
                        no_elite: z["no_elite"].as_bool().unwrap_or(false),
                        chroma_of: z["chroma_of"].as_i64().map(|v| v as i32),
                        knobs,
                        elite_knobs,
                        wild_pool,
                        wild_pool_day,
                        wild_pool_night,
                    },
                );
            }
        }

        // MegaChapters
        let mut mega_chapters = HashMap::new();
        let mut mega_chapters_by_zone = HashMap::new();
        if let Some(mc_arr) = root["mega_chapters"].as_array() {
            for m in mc_arr {
                let key = m["key"].as_str().unwrap_or("").to_string();
                let zone_id = m["zone_id"].as_i64().unwrap_or(0) as i32;
                let entry = MegaChapterEntry {
                    key: key.clone(),
                    mega: m["mega"].as_i64().unwrap_or(0) as i32,
                    reg: m["reg"].as_str().unwrap_or("").to_string(),
                    ch: m["ch"].as_i64().unwrap_or(0) as i32,
                    zone_id,
                    when: m["when"].as_str().map(|s| s.to_string()),
                    trainer: m["trainer"].as_str().map(|s| s.to_string()),
                    shiny: m["shiny"].as_bool().unwrap_or(false),
                    foe_id: m["foe"]["id"].as_i64().unwrap_or(0) as i32,
                    foe_level: m["foe"]["level"].as_i64().unwrap_or(cfg.max_level as i64) as i32,
                    foe_shiny: m["foe"]["shiny"].as_bool().unwrap_or(false),
                    knobs: Knobs {
                        hp: m["knobs"]["hp"].as_f64().unwrap_or(10.0),
                        power: m["knobs"]["power"].as_f64().unwrap_or(0.5),
                    },
                };
                mega_chapters_by_zone.insert(zone_id, key.clone());
                mega_chapters.insert(key, entry);
            }
        }

        // Regions
        let mut regions = Vec::new();
        let mut region_by_key = HashMap::new();
        if let Some(reg_arr) = root["regions"].as_array() {
            for r in reg_arr {
                let key = r["key"].as_str().unwrap_or("").to_string();
                let idx = regions.len();
                region_by_key.insert(key.clone(), idx);
                let dex = r["dex"].as_array().and_then(|a| {
                    Some((a.first()?.as_i64()? as i32, a.get(1)?.as_i64()? as i32))
                });
                let league_chapters = r["league_chapters"]
                    .as_array()
                    .map(|a| a.iter().filter_map(|v| v.as_i64().map(|x| x as i32)).collect())
                    .unwrap_or_default();
                regions.push(RegionEntry {
                    key,
                    name: r["name"].as_str().unwrap_or("").to_string(),
                    open: r["open"].as_bool().unwrap_or(false),
                    dex,
                    league_chapters,
                    first_chapter: r["first_chapter"].as_i64().unwrap_or(0) as i32,
                });
            }
        }

        // League chapters
        let mut league_chapters = HashMap::new();
        if let Some(lc_obj) = root["league_chapters"].as_object() {
            for (k, v) in lc_obj {
                if let Ok(ch) = k.parse::<i32>() {
                    league_chapters.insert(
                        ch,
                        LeagueChapterEntry {
                            ch,
                            reg: v["reg"].as_str().unwrap_or("kanto").to_string(),
                            has_heal: v["has_heal"].as_bool().unwrap_or(false),
                            gym_day: parse_gym_spec(&v["gym_day"]),
                            gym_night: parse_gym_spec(&v["gym_night"]),
                            story_nodes_day: parse_story_nodes(&v["story_nodes_day"]),
                            story_nodes_night: parse_story_nodes(&v["story_nodes_night"]),
                        },
                    );
                }
            }
        }

        // Pre-evolution reverse map (from `evolutions`)
        let mut prevo: HashMap<i32, i32> = HashMap::new();
        for (&from_id, edges) in &evolutions {
            for edge in edges {
                prevo.entry(edge.to).or_insert(from_id);
            }
        }

        // Non-league story chapters
        let mut story_chapters = HashMap::new();
        if let Some(sc_obj) = root["story_chapters"].as_object() {
            for (k, v) in sc_obj {
                if let Ok(ch) = k.parse::<i32>() {
                    let mythical = if v["mythical"].is_object() {
                        Some((
                            v["mythical"]["id"].as_i64().unwrap_or(0) as i32,
                            v["mythical"]["level"].as_i64().unwrap_or(50) as i32,
                        ))
                    } else {
                        None
                    };
                    story_chapters.insert(
                        ch,
                        StoryChapterEntry {
                            ch,
                            reg: v["reg"].as_str().unwrap_or("kanto").to_string(),
                            ace: v["ace"].as_i64().unwrap_or(cfg.max_level as i64) as i32,
                            first_chapter: v["first_chapter"].as_i64().unwrap_or(0) as i32,
                            mythical,
                            steps_day: parse_story_steps(&v["steps_day"]),
                            steps_night: parse_story_steps(&v["steps_night"]),
                        },
                    );
                }
            }
        }

        // BASE_EXP table
        let mut base_exp: HashMap<i32, f64> = HashMap::new();
        if let Some(be_obj) = root["base_exp"].as_object() {
            for (k, v) in be_obj {
                if let (Ok(id), Some(val)) = (k.parse::<i32>(), v.as_f64()) {
                    base_exp.insert(id, val);
                }
            }
        }

        let xp_cfg = parse_xp_config(&root["xp_config"], c);

        let mega_gems = root["mega_gems"].as_array().cloned().unwrap_or_default();
        let team_apart_rules: Vec<(i32, Vec<i32>)> = c["TEAM_APART"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|pair| {
                        let a = pair.as_array()?;
                        let id = a.first()?.as_i64()? as i32;
                        let list = a
                            .get(1)?
                            .as_array()?
                            .iter()
                            .filter_map(|x| x.as_i64().map(|n| n as i32))
                            .collect();
                        Some((id, list))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let fights = root["fights"].as_array().cloned().unwrap_or_default();
        let mut fight_by_key = HashMap::new();
        for f in &fights {
            if let Some(k) = f["key"].as_str() {
                fight_by_key.insert(k.to_string(), f.clone());
            }
        }
        let candy_types = root["candy_types"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default();
        let mut raid_places: HashMap<String, Option<String>> = HashMap::new();
        if let Some(rp) = root["raid_places"].as_object() {
            for (k, v) in rp {
                let w = v["weather"].as_str().map(|s| s.to_string());
                raid_places.insert(k.clone(), w);
            }
        }
        let mut mega_by_base: HashMap<i32, Vec<i32>> = HashMap::new();
        for p in &pokemon {
            if p.is_mega && !p.is_art {
                mega_by_base.entry(p.base_id).or_default().push(p.id);
            }
        }
        let candy_trainer_classes: Vec<(bool, bool)> = root["candy_trainer_classes"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .map(|c| (c["f"].as_bool().unwrap_or(false), c["duo"].as_bool().unwrap_or(false)))
                    .collect()
            })
            .unwrap_or_default();
        let trainer_names_len = root["trainer_names_len"].as_u64().unwrap_or(20) as usize;
        let trainer_names_f_len = root["trainer_names_f_len"].as_u64().unwrap_or(12) as usize;

        Ok(Self {
            file,
            sha256,
            build,
            fo,
            type_names,
            type_by_name,
            type_chart,
            cfg,
            pokemon,
            poke_by_id,
            moves,
            move_by_key,
            struggle_idx,
            evolutions,
            prevo,
            legend_zones,
            mega_chapters,
            mega_chapters_by_zone,
            regions,
            region_by_key,
            league_chapters,
            story_chapters,
            base_exp,
            xp_cfg,
            mega_gems,
            team_apart_rules,
            fights,
            fight_by_key,
            candy_types,
            raid_places,
            mega_by_base,
            candy_trainer_classes,
            trainer_names_len,
            trainer_names_f_len,
            under,
        })
    }

    #[inline]
    pub fn poke(&self, id: i32) -> Option<&PokemonEntry> {
        self.poke_by_id.get(&id).map(|&i| &self.pokemon[i])
    }

    #[inline]
    pub fn team_apart(&self, a: i32, b: i32) -> bool {
        self.team_apart_rules
            .iter()
            .any(|(x, list)| (*x == a && list.contains(&b)) || (*x == b && list.contains(&a)))
    }

    #[inline]
    pub fn type_eff(&self, move_ty: u8, def_types: &[u8], raw: bool) -> f64 {
        let mut m = 1.0_f64;
        for &dt in def_types {
            m *= self.type_chart[(move_ty as usize) * NUM_TYPES + (dt as usize)];
        }
        if raw {
            m
        } else {
            m.clamp(self.cfg.type_eff_min, self.cfg.type_eff_max)
        }
    }

    /// Weather + night damage multiplier for a move type.
    #[inline]
    pub fn weather_damage_mult(&self, weather: Option<&str>, is_night: bool, move_ty: u8) -> f64 {
        let wm = match weather {
            Some(w) => self
                .cfg
                .weather_damage
                .get(w)
                .map(|arr| arr[move_ty as usize])
                .unwrap_or(1.0),
            None => 1.0,
        };
        let nm = if is_night {
            self.cfg.night_damage[move_ty as usize]
        } else {
            1.0
        };
        wm * nm
    }

    /// Exact port of `ra(lv) = Math.floor(0.8 * Math.pow(lv, 2.4) + 10)`.
    #[inline]
    pub fn base_xp(&self, lv: i32) -> f64 {
        (0.8 * (lv as f64).powf(2.4) + 10.0).floor()
    }

    /// Exact port of `ut(lv)` returning `(g, start)`.
    pub fn xp_growth_pair(&self, lv: i32) -> (f64, f64) {
        let segs = &self.xp_cfg.growth_segments;
        let mut g = 1.0_f64;
        let mut start = 1.0_f64;
        for (idx, seg) in segs.iter().enumerate() {
            let next_from = segs.get(idx + 1).map(|s| s.from).unwrap_or(i32::MAX);
            let ls = lv.min(next_from);
            let factor =
                self.xp_cfg.chapter_time_ratio.powf(1.0 / seg.step) * self.xp_cfg.xp_growth_extra;
            if ls > seg.from {
                g *= factor.powf((ls - seg.from) as f64);
            }
            if lv >= seg.from && idx > 0 {
                start = g / factor.powf((lv - seg.from) as f64);
            }
        }
        (g, start)
    }

    /// Exact port of `Game.levelXp(lv)` (`yt(lv) = ra(lv) * ut(lv).start`).
    #[inline]
    pub fn level_xp(&self, lv: i32) -> f64 {
        self.base_xp(lv) * self.xp_growth_pair(lv).1
    }

    /// Exact port of `Game.xpForNext(lv, mon)` (`Ha(lv, mon)`).
    pub fn xp_for_next(&self, lv: i32, rank: u8, xp_region: &str) -> i64 {
        let (g, _) = self.xp_growth_pair(lv);
        let reg_mult = self
            .xp_cfg
            .region_xp
            .get(xp_region)
            .copied()
            .unwrap_or(1.0);
        let r = (rank.min(self.cfg.rank_max)) as i32;
        let val = self.base_xp(lv)
            * g
            * self.xp_cfg.xp_scale
            * reg_mult
            * self.xp_cfg.rank_xp.powi(r);
        val.floor() as i64
    }

    /// Exact port of `An(id)` (family root for buddy KO count).
    pub fn family_root(&self, mut id: i32) -> i32 {
        if let Some(p) = self.poke(id) {
            if p.is_mega {
                id = p.base_id;
            }
        }
        let mut guard = 0;
        while let Some(&from) = self.prevo.get(&id) {
            id = from;
            guard += 1;
            if guard > 8 {
                break;
            }
        }
        id
    }

    /// Exact port of `vt(mon)` (KOs needed for buddy candy).
    pub fn buddy_ko_need(&self, id: i32, level: i32) -> i32 {
        let root = self.family_root(id);
        let tier = self.xp_cfg.rarity_tiers.get(&root).copied().unwrap_or(0);
        let base = self
            .xp_cfg
            .buddy_kos
            .get(tier)
            .copied()
            .or_else(|| self.xp_cfg.buddy_kos.last().copied())
            .unwrap_or(20);
        let ramp = self.xp_cfg.buddy_ramp_level;
        if ramp > 0 && level < ramp {
            base.min(5)
                .max(((base as f64) * (level as f64) / (ramp as f64)).round() as i32)
        } else {
            base
        }
    }
}

fn parse_wild_pool_entries(v: &serde_json::Value) -> Vec<WildPoolEntry> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|e| {
                    let id = e["id"].as_i64()? as i32;
                    let min = e["min"].as_i64().unwrap_or(1) as i32;
                    let max = e["max"].as_i64().unwrap_or(min as i64) as i32;
                    let w = e["w"].as_f64().unwrap_or(1.0);
                    if w > 0.0 {
                        Some(WildPoolEntry { id, min, max, w })
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_class_pools(v: &serde_json::Value) -> Vec<ClassPoolSpec> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| ClassPoolSpec {
                    f: c["f"].as_bool().unwrap_or(false),
                    duo: c["duo"].as_bool().unwrap_or(false),
                    pool: parse_wild_pool_entries(&c["pool"]),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_story_steps(v: &serde_json::Value) -> Vec<StoryStepSpec> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .map(|s| {
                    let weather = if s.get("weather").is_some() {
                        Some(s["weather"].as_str().map(|x| x.to_string()))
                    } else {
                        None
                    };
                    let tsize = s["tsize"].as_array().and_then(|a| {
                        Some((a.first()?.as_i64()? as i32, a.get(1)?.as_i64()? as i32))
                    });
                    let dex = s["dex"].as_array().and_then(|a| {
                        Some((a.first()?.as_i64()? as i32, a.get(1)?.as_i64()? as i32))
                    });
                    let trainer = if s["trainer"].is_object() {
                        let t = &s["trainer"];
                        let team = t["team"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(|e| {
                                        let p = e.as_array()?;
                                        Some((
                                            p.first()?.as_i64()? as i32,
                                            p.get(1)?.as_i64()? as i32,
                                            p.get(2).and_then(|x| x.as_u64()).unwrap_or(0) as u8,
                                        ))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        Some(TrainerSpec {
                            name: t["name"].as_str().unwrap_or("").to_string(),
                            team,
                            power: t["power"].as_f64(),
                            gym_trainer: t["gym_trainer"].as_bool().unwrap_or(false),
                            league: t["league"].as_bool().unwrap_or(false),
                            rank: t["rank"].as_u64().unwrap_or(0) as u8,
                            stat_mult: t["stat_mult"].as_f64().unwrap_or(1.0),
                        })
                    } else {
                        None
                    };
                    let static_foe = if s["static_foe"].is_object() {
                        let st = &s["static_foe"];
                        Some((
                            st["id"].as_i64().unwrap_or(0) as i32,
                            st["level"].as_i64().unwrap_or(50) as i32,
                            st["shiny"].as_bool().unwrap_or(false),
                            st["power"].as_f64(),
                        ))
                    } else {
                        None
                    };
                    let gym_trainers = s["gym_trainers"]
                        .as_array()
                        .map(|a| {
                            a.iter()
                                .map(|gt| GymTrainerGenSpec {
                                    power: gt["power"].as_f64(),
                                    has_lv: gt["has_lv"].as_bool().unwrap_or(true),
                                    dex: gt["dex"].as_array().and_then(|d| {
                                        Some((
                                            d.first()?.as_i64()? as i32,
                                            d.get(1)?.as_i64()? as i32,
                                        ))
                                    }),
                                    class_pools: parse_class_pools(&gt["class_pools"]),
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let gym = if s["gym"].is_object() {
                        parse_gym_spec(&s["gym"])
                    } else {
                        None
                    };
                    StoryStepSpec {
                        kind: s["kind"].as_str().unwrap_or("").to_string(),
                        name: s["name"].as_str().unwrap_or("").to_string(),
                        bg: s["bg"].as_str().map(|x| x.to_string()),
                        indoor: s["indoor"].as_bool().unwrap_or(false),
                        weather,
                        wild: s["wild"].as_u64().unwrap_or(0) as usize,
                        trainers: s["trainers"].as_u64().unwrap_or(0) as usize,
                        tsize,
                        item: s["item"].as_bool().unwrap_or(false),
                        candy: s["candy"].as_str().map(|x| x.to_string()),
                        quest_find_p: s["quest_find_p"].as_f64(),
                        has_lv: s["has_lv"].as_bool().unwrap_or(true),
                        dex,
                        wild_pool: parse_wild_pool_entries(&s["wild_pool"]),
                        class_pools: parse_class_pools(&s["class_pools"]),
                        has_phenom: s["has_phenom"].as_bool().unwrap_or(false),
                        chapter_boss: s["chapter_boss"].as_bool().unwrap_or(false),
                        chance: s["chance"].as_f64(),
                        once: s["once"].as_str().map(|x| x.to_string()),
                        trainer,
                        static_foe,
                        gym_trainers,
                        gym,
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_xp_config(x: &serde_json::Value, c: &serde_json::Value) -> XpConfig {
    let mut region_xp = HashMap::new();
    if let Some(obj) = x["region_xp"].as_object() {
        for (k, v) in obj {
            if let Some(m) = v.as_f64() {
                region_xp.insert(k.clone(), m);
            }
        }
    }
    let mut league_trainer_xp = HashMap::new();
    if let Some(obj) = x["league_trainer_xp"].as_object() {
        for (k, v) in obj {
            if let Some(m) = v.as_f64() {
                league_trainer_xp.insert(k.clone(), m);
            }
        }
    }
    let growth_segments = x["growth_segments"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|s| XpGrowthSegment {
                    from: s["from"].as_i64().unwrap_or(10) as i32,
                    step: s["step"].as_f64().unwrap_or(8.0),
                })
                .collect()
        })
        .unwrap_or_else(|| vec![XpGrowthSegment { from: 10, step: 8.0 }]);
    let stage_odds = x["stage_odds"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_f64()).collect())
        .unwrap_or_else(|| vec![70.0, 25.0, 5.0]);
    let trainer_level_bonus = [
        x["trainer_level_bonus"][0].as_i64().unwrap_or(0) as i32,
        x["trainer_level_bonus"][1].as_i64().unwrap_or(1) as i32,
    ];
    let phenom_chance = [
        x["phenom_chance"][0].as_f64().unwrap_or(0.05),
        x["phenom_chance"][1].as_f64().unwrap_or(0.1),
    ];
    let buddy_kos = x["buddy_kos"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_i64().map(|n| n as i32)).collect())
        .unwrap_or_else(|| vec![10, 15, 25, 40, 60, 80]);
    let diurnal_ids = x["diurnal_ids"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_i64().map(|n| n as i32)).collect())
        .unwrap_or_default();
    let mut rarity_tiers = HashMap::new();
    if let Some(obj) = x["rarity_tiers"].as_object() {
        for (k, v) in obj {
            if let (Ok(id), Some(ti)) = (k.parse::<i32>(), v.as_u64()) {
                rarity_tiers.insert(id, ti as usize);
            }
        }
    }
    XpConfig {
        chapter_time_ratio: x["chapter_time_ratio"]
            .as_f64()
            .unwrap_or_else(|| (400.0_f64 / 10.0).powf(1.0 / 13.0)),
        xp_low_below: x["xp_low_below"].as_i64().unwrap_or(10) as i32,
        xp_low_max: x["xp_low_max"].as_f64().unwrap_or(3.0),
        xp_wins_per_level: x["xp_wins_per_level"].as_f64().unwrap_or(15.0),
        xp_growth_from: x["xp_growth_from"].as_i64().unwrap_or(10) as i32,
        xp_scale: x["xp_scale"].as_f64().unwrap_or(3.0),
        xp_growth_extra: x["xp_growth_extra"].as_f64().unwrap_or(1.0),
        xp_base_ref: x["xp_base_ref"].as_f64().unwrap_or(60.0),
        xp_active_bonus: x["xp_active_bonus"].as_f64().unwrap_or(1.1),
        buddy_xp_mult: x["buddy_xp_mult"].as_f64().unwrap_or(1.3),
        offline_xp_mult: x["offline_xp_mult"].as_f64().unwrap_or(1.0),
        rank_xp: x["rank_xp"].as_f64().unwrap_or(1.5),
        candy_level_share: x["candy_level_share"].as_f64().unwrap_or(0.5),
        buddy_kos,
        buddy_ramp_level: x["buddy_ramp_level"].as_i64().unwrap_or(0) as i32,
        region_xp,
        league_trainer_xp,
        growth_segments,
        stage_odds,
        trainer_level_bonus,
        trainer_evolved_chance: x["trainer_evolved_chance"].as_f64().unwrap_or(0.75),
        trainer_item_evo_level: x["trainer_item_evo_level"]
            .as_i64()
            .unwrap_or(c["TRAINER_ITEM_EVO_LEVEL"].as_i64().unwrap_or(40))
            as i32,
        item_event_chance: x["item_event_chance"].as_f64().unwrap_or(0.7),
        night_sleep: x["night_sleep"].as_f64().unwrap_or(0.35),
        mew_chance: x["mew_chance"].as_f64().unwrap_or(3e-4),
        level_cap_margin: x["level_cap_margin"].as_i64().unwrap_or(5) as i32,
        phenom_chance,
        phenom_item: x["phenom_item"].as_f64().unwrap_or(0.2),
        diurnal_ids,
        rarity_tiers,
    }
}

fn parse_gym_spec(v: &serde_json::Value) -> Option<GymSpec> {
    if v.is_null() {
        return None;
    }
    let team = v["team"]
        .as_array()?
        .iter()
        .filter_map(|pair| {
            let a = pair.as_array()?;
            Some((a.first()?.as_i64()? as i32, a.get(1)?.as_i64()? as i32))
        })
        .collect();
    Some(GymSpec {
        leader: v["leader"].as_str().unwrap_or("").to_string(),
        double: v["double"].as_bool().unwrap_or(false),
        power: v["power"].as_f64().unwrap_or(1.0),
        team,
    })
}

fn parse_story_nodes(v: &serde_json::Value) -> Vec<StoryNodeSpec> {
    v.as_array()
        .map(|arr| {
            arr.iter()
                .map(|n| {
                    let weather = if n.get("weather").is_some() {
                        Some(n["weather"].as_str().map(|s| s.to_string()))
                    } else {
                        None
                    };
                    let gym = if n.get("gym").is_some() {
                        parse_gym_spec(&n["gym"])
                    } else {
                        None
                    };
                    let trainer = if n.get("trainer").is_some() && !n["trainer"].is_null() {
                        let t = &n["trainer"];
                        let team = t["team"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(|e| {
                                        let p = e.as_array()?;
                                        Some((
                                            p.first()?.as_i64()? as i32,
                                            p.get(1)?.as_i64()? as i32,
                                            p.get(2).and_then(|x| x.as_u64()).unwrap_or(0) as u8,
                                        ))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        Some(TrainerSpec {
                            name: t["name"].as_str().unwrap_or("").to_string(),
                            team,
                            power: t["power"].as_f64(),
                            gym_trainer: t["gym_trainer"].as_bool().unwrap_or(false),
                            league: t["league"].as_bool().unwrap_or(false),
                            rank: t["rank"].as_u64().unwrap_or(0) as u8,
                            stat_mult: t["stat_mult"].as_f64().unwrap_or(1.0),
                        })
                    } else {
                        None
                    };
                    let static_foe = if n.get("static_foe").is_some() && !n["static_foe"].is_null()
                    {
                        let s = &n["static_foe"];
                        Some((
                            s["id"].as_i64().unwrap_or(0) as i32,
                            s["level"].as_i64().unwrap_or(100) as i32,
                            s["shiny"].as_bool().unwrap_or(false),
                            s["power"].as_f64(),
                        ))
                    } else {
                        None
                    };
                    StoryNodeSpec {
                        kind: n["type"].as_str().unwrap_or("").to_string(),
                        name: n["name"].as_str().unwrap_or("").to_string(),
                        bg: n["bg"].as_str().map(|s| s.to_string()),
                        ch: n["ch"].as_i64().unwrap_or(0) as i32,
                        indoor: n["indoor"].as_bool().unwrap_or(false),
                        weather,
                        chapter_boss: n["chapter_boss"].as_bool().unwrap_or(false),
                        gym,
                        trainer,
                        static_foe,
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_u8_f64_map(v: &serde_json::Value) -> HashMap<u8, f64> {
    let mut out = HashMap::new();
    if let Some(obj) = v.as_object() {
        for (k, val) in obj {
            if let (Ok(ki), Some(fv)) = (k.parse::<u8>(), val.as_f64()) {
                out.insert(ki, fv);
            }
        }
    }
    out
}

fn parse_i32_vec(v: &serde_json::Value) -> Vec<i32> {
    v.as_array()
        .map(|a| a.iter().filter_map(|x| x.as_i64().map(|n| n as i32)).collect())
        .unwrap_or_default()
}

fn parse_battle_config(c: &serde_json::Value, type_by_name: &HashMap<String, u8>) -> BattleConfig {
    let acc_curve = [
        c["ACC_CURVE"][0].as_f64().unwrap_or(40.0),
        c["ACC_CURVE"][1].as_f64().unwrap_or(150.0),
        c["ACC_CURVE"][2].as_f64().unwrap_or(80.0),
    ];

    let mut weather_damage = HashMap::new();
    if let Some(wtypes) = c["WEATHER"]["TYPES"].as_object() {
        for (wkey, wval) in wtypes {
            let mut arr = [1.0_f64; NUM_TYPES];
            if let Some(dmg) = wval["damage"].as_object() {
                for (tname, mv) in dmg {
                    if let (Some(&ti), Some(m)) = (type_by_name.get(tname), mv.as_f64()) {
                        arr[ti as usize] = m;
                    }
                }
            }
            weather_damage.insert(wkey.clone(), arr);
        }
    }

    let mut night_damage = [1.0_f64; NUM_TYPES];
    if let Some(nd) = c["NIGHT_DAMAGE"].as_object() {
        for (tname, mv) in nd {
            if let (Some(&ti), Some(m)) = (type_by_name.get(tname), mv.as_f64()) {
                night_damage[ti as usize] = m;
            }
        }
    }

    let sr_on: HashSet<String> = c["STATUS_RESIST"]["ON"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();

    let mut raid_boss_adj = HashMap::new();
    if let Some(adj) = c["RAID"]["BOSS"]["ADJ"].as_object() {
        for (k, v) in adj {
            if let (Ok(id), Some(m)) = (k.parse::<i32>(), v.as_f64()) {
                raid_boss_adj.insert(id, m);
            }
        }
    }

    let candy_curve = c["CANDY_RUN"]["CURVE"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|p| {
                    let pa = p.as_array()?;
                    Some((pa.first()?.as_i64()? as i32, pa.get(1)?.as_f64()?))
                })
                .collect()
        })
        .unwrap_or_else(|| vec![(1, 80.0), (56, 100.0)]);

    BattleConfig {
        max_level: c["MAX_LEVEL"].as_i64().unwrap_or(100) as i32,
        team_size: c["TEAM_SIZE"].as_u64().unwrap_or(6) as usize,
        hp_level_max: c["HP_LEVEL_MAX"].as_f64().unwrap_or(2.5),
        hp_level_scale: c["HP_LEVEL_SCALE"].as_f64().unwrap_or(1.5),
        hp_boost: c["HP_BOOST"].as_f64().unwrap_or(1.1),
        level_gap: c["LEVEL_GAP"].as_f64().unwrap_or(1.06),
        crit_chance: c["CRIT_CHANCE"].as_f64().unwrap_or(1.0 / 24.0),
        crit_mult: c["CRIT_MULT"].as_f64().unwrap_or(1.5),
        type_eff_min: c["TYPE_EFF_MIN"].as_f64().unwrap_or(0.0),
        type_eff_max: c["TYPE_EFF_MAX"].as_f64().unwrap_or(4.0),
        gym_damage: c["GYM_DAMAGE"].as_f64().unwrap_or(1.3),
        gym_hp_mult: c["GYM_HP_MULT"].as_f64().unwrap_or(1.3),
        gym_team_exp: c["GYM_TEAM_EXP"].as_f64().unwrap_or(0.7),
        gym_trainer_damage: c["GYM_TRAINERS"]["damage"].as_f64().unwrap_or(1.0),
        enemy_damage_wild: c["ENEMY_DAMAGE"]["wild"].as_f64().unwrap_or(0.85),
        enemy_damage_trainer: c["ENEMY_DAMAGE"]["trainer"].as_f64().unwrap_or(0.9),
        enemy_damage_static: c["ENEMY_DAMAGE"]["static"].as_f64().unwrap_or(1.0),
        enemy_hp_per_ally: c["ENEMY_HP_PER_ALLY"].as_f64().unwrap_or(0.7),
        boss_zone_total: c["BOSS_ZONE_TOTAL"].as_f64().unwrap_or(1.0),
        stall_rounds: c["STALL_ROUNDS"].as_i64().unwrap_or(8) as i32,
        max_rounds: c["MAX_ROUNDS"].as_i64().unwrap_or(200) as i32,
        status_move_chance: c["STATUS_MOVE_CHANCE"].as_f64().unwrap_or(0.3),
        thaw_chance: c["THAW_CHANCE"].as_f64().unwrap_or(0.2),
        full_para_chance: c["FULL_PARA_CHANCE"].as_f64().unwrap_or(0.25),
        confusion_self_hit: c["CONFUSION_SELF_HIT"].as_f64().unwrap_or(0.33),
        acc_curve,
        double_chance: c["DOUBLE_CHANCE"].as_f64().unwrap_or(0.3),
        triple_chance: c["TRIPLE"]["CHANCE"].as_f64().unwrap_or(0.15),
        triple_regions: c["TRIPLE"]["REGIONS"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default(),
        shiny_stat_bonus: c["SHINY_STAT_BONUS"].as_f64().unwrap_or(0.1),
        shiny_dex_on: c["SHINY_DEX"]["ON"].as_bool().unwrap_or(true),
        shiny_dex_max: c["SHINY_DEX"]["MAX"].as_f64().unwrap_or(0.2),
        shiny_dex_steps: c["SHINY_DEX"]["STEPS"].as_u64().unwrap_or(10) as usize,
        rank_max: c["UNDERGROUND"]["RANK_MAX"].as_u64().unwrap_or(5) as u8,
        rank_stat: c["UNDERGROUND"]["RANK_STAT"].as_f64().unwrap_or(1.15),
        taste_max: c["TASTES"]["MAX"].as_f64().unwrap_or(25.0),
        taste_cap: c["TASTES"]["CAP"].as_f64().unwrap_or(0.2),
        taste_lin: c["TASTES"]["LIN"].as_f64().unwrap_or(0.4),
        taste_dis0: c["TASTES"]["DIS0"].as_f64().unwrap_or(0.2),
        legend_wild_count: c["LEGEND_ZONE"]["WILD"].as_u64().unwrap_or(4) as usize,
        legend_wild_lv: [
            c["LEGEND_ZONE"]["WILD_LV"][0].as_i64().unwrap_or(12) as i32,
            c["LEGEND_ZONE"]["WILD_LV"][1].as_i64().unwrap_or(6) as i32,
        ],
        legend_hp: c["LEGEND_ZONE"]["HP"].as_f64().unwrap_or(3.0),
        legend_power: c["LEGEND_ZONE"]["POWER"].as_f64().unwrap_or(0.5),
        legend_counter: c["LEGEND_ZONE"]["COUNTER"].as_f64().unwrap_or(0.3),
        legend_rage: c["LEGEND_ZONE"]["RAGE"].as_i64().unwrap_or(8) as i32,
        legend_burst: c["LEGEND_ZONE"]["BURST"].as_f64().unwrap_or(1.0),
        legend_aura: c["LEGEND_ZONE"]["AURA"].as_f64().unwrap_or(1.0),
        elite_over: c["ELITE"]["OVER"].as_f64().unwrap_or(0.1),
        elite_legends: c["ELITE"]["LEGENDS"].as_u64().unwrap_or(1) as usize,
        elite_tiers: c["ELITE"]["TIERS"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_u64().map(|x| x as u8)).collect())
            .unwrap_or_else(|| vec![1, 2, 3, 4, 5]),
        elite_hurt: parse_u8_f64_map(&c["ELITE"]["HURT"]),
        elite_resist: parse_u8_f64_map(&c["ELITE"]["RESIST"]),
        elite_league_power: parse_u8_f64_map(&c["ELITE"]["LEAGUE"]["POWER"]),
        boss_hurt: c["BOSS_STATUS"]["HURT"].as_f64().unwrap_or(60.0),
        boss_dot_turns: c["BOSS_STATUS"]["DOT_TURNS"].as_i64().unwrap_or(4) as i32,
        boss_lock_max: c["BOSS_STATUS"]["LOCK_MAX"].as_i64().unwrap_or(2) as i32,
        boss_lock_cd: c["BOSS_STATUS"]["LOCK_CD"].as_i64().unwrap_or(2) as i32,
        boss_para_block: c["BOSS_STATUS"]["PARA_BLOCK"].as_f64().unwrap_or(0.2),
        boss_fade_sleep: parse_i32_vec(&c["BOSS_STATUS"]["FADE"]["sleep"]),
        boss_fade_freeze: parse_i32_vec(&c["BOSS_STATUS"]["FADE"]["freeze"]),
        boss_fade_para: parse_i32_vec(&c["BOSS_STATUS"]["FADE"]["paralysis"]),
        status_dot_turns: c["STATUS_FX"]["DOT_TURNS"].as_i64().unwrap_or(5) as i32,
        status_para_turns: c["STATUS_FX"]["PARA_TURNS"].as_i64().unwrap_or(3) as i32,
        status_stat_burn: c["STATUS_FX"]["STAT"]["burn"][1].as_f64().unwrap_or(0.75),
        status_stat_poison: c["STATUS_FX"]["STAT"]["poison"][1].as_f64().unwrap_or(0.75),
        status_stat_sleep: c["STATUS_FX"]["STAT"]["sleep"][1].as_f64().unwrap_or(0.75),
        status_stat_freeze: c["STATUS_FX"]["STAT"]["freeze"][1].as_f64().unwrap_or(0.75),
        status_resist: StatusResistCfg {
            step: c["STATUS_RESIST"]["STEP"].as_f64().unwrap_or(0.6),
            floor: c["STATUS_RESIST"]["FLOOR"].as_f64().unwrap_or(0.25),
            edge_lands: c["STATUS_RESIST"]["EDGE_LANDS"].as_u64().unwrap_or(6) as usize,
            on_sleep: sr_on.contains("sleep"),
            on_freeze: sr_on.contains("freeze"),
            on_paralysis: sr_on.contains("paralysis"),
            on_burn: sr_on.contains("burn"),
            on_poison: sr_on.contains("poison"),
            on_confusion: sr_on.contains("confusion"),
        },
        status_sure: c["STATUS_SURE"].as_f64().unwrap_or(0.15),
        status_team: c["STATUS_TEAM"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_f64()).collect())
            .unwrap_or_else(|| vec![1.0, 0.5]),
        status_para_cost: c["STATUS_PARA_COST"].as_f64().unwrap_or(1.0),
        multi_hit_odds: c["MULTI_HIT_ODDS"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_f64()).collect())
            .unwrap_or_else(|| vec![0.35, 0.35, 0.15, 0.15]),
        trainer_item_evo_level: c["TRAINER_ITEM_EVO_LEVEL"].as_i64().unwrap_or(36) as i32,
        weather_damage,
        night_damage,
        raid_level: c["RAID"]["LEVEL"].as_i64().unwrap_or(100) as i32,
        raid_mine: c["RAID"]["MINE"].as_u64().unwrap_or(2) as usize,
        raid_allies: c["RAID"]["ALLIES"].as_u64().unwrap_or(2) as usize,
        raid_boss_hp: c["RAID"]["BOSS"]["HP"].as_f64().unwrap_or(3.3),
        raid_boss_power: c["RAID"]["BOSS"]["POWER"].as_f64().unwrap_or(0.7),
        raid_boss_bst_ref: c["RAID"]["BOSS"]["BST_REF"].as_f64().unwrap_or(500.0),
        raid_boss_hp_exp: c["RAID"]["BOSS"]["HP_EXP"].as_f64().unwrap_or(1.8),
        raid_boss_power_exp: c["RAID"]["BOSS"]["POWER_EXP"].as_f64().unwrap_or(1.0),
        raid_boss_adj,
        raid_weather_boost: c["RAID"]["WEATHER_BOOST"].as_f64().unwrap_or(1.2),
        wb_team: c["WORLDBOSS"]["TEAM"].as_u64().unwrap_or(6) as usize,
        wb_run_s: c["WORLDBOSS"]["RUN_S"].as_f64().unwrap_or(60.0),
        wb_ref: c["WORLDBOSS"]["REF"].as_f64().unwrap_or(1300.0),
        wb_run_exp: c["WORLDBOSS"]["RUN_EXP"].as_f64().unwrap_or(0.5),
        wb_min_s: c["WORLDBOSS"]["MIN_S"].as_f64().unwrap_or(20.0),
        wb_max_s: c["WORLDBOSS"]["MAX_S"].as_f64().unwrap_or(80.0),
        wb_dps: c["WORLDBOSS"]["DPS"].as_f64().unwrap_or(1.0),
        wb_spread: c["WORLDBOSS"]["SPREAD"].as_f64().unwrap_or(0.1),
        candy_team: c["CANDY_RUN"]["TEAM"].as_u64().unwrap_or(6) as usize,
        candy_size: c["CANDY_RUN"]["SIZE"].as_u64().unwrap_or(6) as usize,
        candy_curve,
        candy_rank_from: c["CANDY_RUN"]["RANK_FROM"].as_i64().unwrap_or(60) as i32,
        candy_rank_every: c["CANDY_RUN"]["RANK_EVERY"].as_i64().unwrap_or(5) as i32,
        candy_over_after: c["CANDY_RUN"]["OVER_AFTER"].as_f64().unwrap_or(0.04),
        candy_camp: c["CANDY_RUN"]["CAMP"].as_i64().unwrap_or(5) as i32,
        candy_step: c["CANDY_RUN"]["STEP"].as_i64().unwrap_or(5) as i32,
    }
}

fn parse_under_config(c: &serde_json::Value, type_by_name: &HashMap<String, u8>) -> UnderConfig {
    let u = &c["UNDERGROUND"];
    let mut themes = Vec::new();
    if let Some(arr) = u["THEMES"].as_array() {
        for t in arr {
            let key = t["key"].as_str().unwrap_or("").to_string();
            let name = t["name"].as_str().unwrap_or("").to_string();
            let types = t["types"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| {
                            let s = v.as_str()?;
                            type_by_name.get(s).copied()
                        })
                        .collect()
                })
                .unwrap_or_default();
            if !key.is_empty() {
                themes.push(UnderTheme { key, name, types });
            }
        }
    }
    let bands = u["LOOT"]["BANDS"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_i64().map(|x| x as i32)).collect())
        .unwrap_or_else(|| vec![1, 25, 50, 75, 100, 150, 200]);
    let n_bands = bands.len().max(1);
    let mut geode_items = Vec::new();
    let mut other_wall_w = vec![0.0; n_bands];
    let mut other_guard_w = vec![0.0; n_bands];
    if let Some(items) = u["LOOT"]["ITEMS"].as_array() {
        for it in items {
            let w = it["w"]
                .as_array()
                .map(|a| a.iter().filter_map(|v| v.as_f64()).collect::<Vec<_>>())
                .unwrap_or_default();
            let guard = it["guard"].as_bool().unwrap_or(false);
            let kind = it["kind"].as_str().unwrap_or("");
            if kind == "geode" {
                let tier = it["tier"].as_u64().unwrap_or(0) as u8;
                geode_items.push((tier.min(4), guard, w));
            } else {
                for b in 0..n_bands {
                    let wv = w.get(b).copied().unwrap_or(0.0);
                    if wv <= 0.0 {
                        continue;
                    }
                    other_wall_w[b] += wv;
                    if guard {
                        other_guard_w[b] += wv;
                    }
                }
            }
        }
    }
    let mut start_bonus = HashMap::new();
    if let Some(obj) = u["START_BONUS"].as_object() {
        for (k, v) in obj {
            if let (Ok(floor), Some(mult)) = (k.parse::<i32>(), v.as_f64()) {
                start_bonus.insert(floor, mult);
            }
        }
    }
    UnderConfig {
        team: u["TEAM"].as_u64().unwrap_or(3) as usize,
        lv0: u["LV0"].as_i64().unwrap_or(30) as i32,
        step: u["STEP"].as_f64().unwrap_or(0.7),
        floors: u["FLOORS"].as_i64().unwrap_or(1000) as i32,
        camp: u["CAMP"].as_f64().unwrap_or(0.17),
        guard_every: u["GUARD_EVERY"].as_i64().unwrap_or(10) as i32,
        guard_mult: u["GUARD_MULT"].as_f64().unwrap_or(2.0),
        guard_pool: u["GUARD_POOL"].as_u64().unwrap_or(10) as usize,
        over: u["OVER"].as_f64().unwrap_or(0.007),
        deep_from: u["DEEP_FROM"].as_i64().unwrap_or(200) as i32,
        deep_over: u["DEEP_OVER"].as_f64().unwrap_or(0.002),
        deep2_from: u["DEEP2_FROM"].as_i64().unwrap_or(250) as i32,
        deep2_over: u["DEEP2_OVER"].as_f64().unwrap_or(0.003),
        foe_ranks_from: u["FOE_RANKS"]["FROM"].as_i64().unwrap_or(100) as i32,
        foe_ranks_every: u["FOE_RANKS"]["EVERY"].as_i64().unwrap_or(50) as i32,
        foe_ranks_after: u["FOE_RANKS"]["AFTER"].as_f64().unwrap_or(0.01),
        rank_max: u["RANK_MAX"].as_u64().unwrap_or(5) as u8,
        extra_from: u["EXTRA_FIGHTS"]["FROM"].as_i64().unwrap_or(250) as i32,
        extra_to: u["EXTRA_FIGHTS"]["TO"].as_i64().unwrap_or(400) as i32,
        extra_max: u["EXTRA_FIGHTS"]["MAX"].as_f64().unwrap_or(2.0),
        loot_mult: u["LOOT_MULT"].as_f64().unwrap_or(1.2),
        wall_rolls: u["LOOT"]["WALL_ROLLS"].as_i64().unwrap_or(2) as i32,
        guard_rolls: u["LOOT"]["GUARD_ROLLS"].as_i64().unwrap_or(2) as i32,
        bands,
        geode_items,
        other_wall_w,
        other_guard_w,
        start_floors: u["START_FLOORS"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_i64().map(|x| x as i32)).collect())
            .unwrap_or_else(|| vec![25, 50, 75, 100, 150]),
        start_bonus,
        themes,
    }
}
