//! Exact port of Poke'Catch `Adventure.step` battle engine + Phase 1 & Phase 2 fight staging.

use crate::data::{
    ClassPoolSpec, GameData, LegendZoneEntry, StatusKind, StoryChapterEntry, WildPoolEntry,
};
use crate::rng::{fixed_roll, AwayDice};
use crate::stats::{
    calc_damage, can_get_status, choose_move, cur_hp, eff_level, hit_powers, learn_of, max_hp,
    min_power, move_acc, move_power, pick_status_move, rank_aura, riposte_move, stats_of,
    zone_counter_move, ChosenMove, Mon, StatContext, DITTO_ID,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FightSpec {
    pub key: String,
    pub kind: String, // zone | elite | legmega | mega | gym | league | wb | raid | candy | underground
    #[serde(default)]
    pub id: i32,
    #[serde(default)]
    pub foe: i32,
    #[serde(default)]
    pub reg: String,
    #[serde(default)]
    pub tier: u8,
    #[serde(default)]
    pub chroma: u8,
    #[serde(default)]
    pub step: u8,
    #[serde(default)]
    pub ch: i32,
    #[serde(default)]
    pub from: i32,
    #[serde(default)]
    pub mch: Option<String>,
    #[serde(default)]
    pub weather: Option<String>,
    #[serde(default)]
    pub is_night: bool,
    #[serde(default)]
    pub shiny: Option<bool>,
    #[serde(default)]
    pub phase: Option<String>,
    /// Raid allies (bot teams) or custom raid boss
    #[serde(default)]
    pub raid_boss: Option<i32>,
    #[serde(default)]
    pub raid_allies: Vec<MonInput>,
    /// CandyRun daily type, day string (`YYYY-MM-DD`), start floor, max dex, cap
    #[serde(default)]
    pub candy_type: Option<String>,
    #[serde(default)]
    pub candy_day: Option<String>,
    #[serde(default)]
    pub candy_start: Option<i32>,
    #[serde(default)]
    pub candy_max_floor: Option<i32>,
    #[serde(default)]
    pub candy_dex_max: Option<i32>,
    /// Underground expedition theme key, start floor, best record, dex cap
    #[serde(default)]
    pub under_theme: Option<String>,
    #[serde(default)]
    pub under_start: Option<i32>,
    #[serde(default)]
    pub under_best: Option<i32>,
    #[serde(default)]
    pub under_dex_max: Option<i32>,
    #[serde(default)]
    pub under_max_floor: Option<i32>,
    #[serde(default)]
    pub under_force_max_level: Option<bool>,
    /// WorldBoss shield damage multiplier (default 1.0; e.g. 1.5 or 2.0 on low HP boost)
    #[serde(default)]
    pub wb_boost: Option<f64>,
    /// Optional explicit shiny bonus map by region (for player BOX with shiny dex)
    #[serde(default)]
    pub shiny_bonuses: HashMap<String, f64>,
    /// Optional trainer key (`"${since}:${id}"`, defaults to `":"`)
    #[serde(default)]
    pub trainer_key: Option<String>,
    /// Whether `Adventure` `_t()` casino is unlocked (badges + chapter region).
    /// When true, trainer victories consume 1 `la()` for `COINS.trainerChance` (even if chance is 0).
    #[serde(default)]
    pub casino_ok: Option<bool>,
    /// Story grind flags & XP tracking parameters (for `xp_trials` and real-level training)
    #[serde(default)]
    pub route_grind: bool,
    #[serde(default)]
    pub track_xp: bool,
    #[serde(default)]
    pub xp_region: Option<String>,
    #[serde(default)]
    pub xp_level_cap: Option<i32>,
    #[serde(default)]
    pub xp_buff_mult: Option<f64>,
    #[serde(default)]
    pub buddy_uid: Option<String>,
    #[serde(default)]
    pub buddy_ko: i32,
    #[serde(default)]
    pub wild_count: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct MonInput {
    pub uid: String,
    pub id: i32,
    pub level: i32,
    #[serde(default)]
    pub xp: i64,
    #[serde(default)]
    pub rank: u8,
    #[serde(default)]
    pub shiny: bool,
    #[serde(default)]
    pub taste: Option<crate::stats::TasteSpec>,
    #[serde(default)]
    pub ban: Vec<String>,
}

impl MonInput {
    pub fn to_mon(&self, data: &GameData) -> Mon {
        let ban: Vec<u16> = self
            .ban
            .iter()
            .filter_map(|k| data.move_by_key.get(k).copied())
            .collect();
        let mut m = Mon::new_ally(
            self.uid.clone(),
            self.id,
            self.level,
            self.rank,
            self.shiny,
            self.taste.clone(),
            ban,
        );
        m.xp = self.xp.max(0);
        m
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TrialResult {
    pub seed: i32,
    pub win: bool,
    pub prog: f64,
    pub steps: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xp: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub trace: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BattleKind {
    Wild,
    Static,
    Trainer,
    Gym,
}

#[derive(Clone, Debug)]
struct StagedNode {
    kind: NodeKind,
    weather: Option<String>,
    is_night: bool,
}

#[derive(Clone, Debug)]
enum NodeKind {
    Heal,
    WildWay {
        zone_id: i32,
        dex_max: i32,
        lv_min: i32,
        lv_max: i32,
    },
    StoryWild {
        ch: i32,
        dex_max: i32,
        node_dex: Option<(i32, i32)>,
        wild_pool: Vec<WildPoolEntry>,
        mythical: Option<(i32, i32)>,
        indoor: bool,
        level_cap: i32,
    },
    StoryTrainerGen {
        ch: i32,
        first_chapter: i32,
        ace: i32,
        dex_max: i32,
        node_dex: Option<(i32, i32)>,
        class_pools: Vec<ClassPoolSpec>,
        size_fixed: Option<usize>,
        gym_trainer: bool,
        league: bool,
        has_lv: bool,
        power: f64,
        rank: u8,
        stat_mult: f64,
    },
    StaticBoss {
        foe_id: i32,
        level: i32,
        shiny: bool,
        zone_id: Option<i32>,
        elite: u8,
        chroma: u8,
        power: f64,
        hp_power: f64,
        is_boss: bool,
        is_raid: bool,
        mega_raid_key: Option<String>,
    },
    GymBattle {
        leader: String,
        double: bool,
        power: f64,
        elite: u8,
        team: Vec<(i32, i32)>,
    },
    TrainerBattle {
        team: Vec<(i32, i32, u8)>,
        power: f64,
        rank: u8,
        stat_mult: f64,
        league: bool,
    },
}

#[derive(Clone, Debug)]
struct QueueEntry {
    ally: bool,
    uid: String,
}

struct XpTracker {
    enabled: bool,
    fight_reg: String,
    xp_region: String,
    level_cap: i32,
    xp_buff_mult: f64,
    buddy_uid: Option<String>,
    buddy_ko: i32,
    wild_count: i64,
    trainer_key: String,
    initial: Vec<(i32, i64)>,
}

struct ActiveBattle {
    kind: BattleKind,
    enemies: Vec<Mon>,
    slots: usize,
    foe_slots: usize,
    allies: Vec<String>,
    foes: Vec<String>,
    queue: Vec<QueueEntry>,
    turn: i32,
    calm: i32,
    zone_id: Option<i32>,
    elite: u8,
    is_boss: bool,
    is_raid: bool,
    is_league: bool,
    chapter_boss: bool,
    power: f64,
    hp_power: f64,
    gym_power: f64,
    /// Tracks which enemies have already granted KO XP in this battle
    xp_awarded: Vec<bool>,
    /// Status resistance counter per target uid (`battle.sr[uid]`)
    sr: HashMap<String, i32>,
    /// Matchup cache (`ro.m`) per battle
    rt_cache: HashMap<(String, i32, i32, u8, String, i32), f64>,
    weather: Option<String>,
    is_night: bool,
}

impl ActiveBattle {
    fn enemy_damage_mult(&self, data: &GameData) -> f64 {
        match self.kind {
            BattleKind::Gym => data.cfg.gym_damage * self.gym_power,
            BattleKind::Wild => data.cfg.enemy_damage_wild * self.power,
            BattleKind::Trainer => data.cfg.enemy_damage_trainer * self.power,
            BattleKind::Static => data.cfg.enemy_damage_static * self.power,
        }
    }

    fn alive_enemies_indices(&self) -> Vec<usize> {
        self.enemies
            .iter()
            .enumerate()
            .filter(|(_, e)| e.hp.unwrap_or(1) > 0)
            .map(|(i, _)| i)
            .collect()
    }

    fn active_foe_indices(&self) -> Vec<usize> {
        self.foes
            .iter()
            .filter_map(|uid| {
                self.enemies
                    .iter()
                    .position(|e| e.uid == *uid && e.hp.unwrap_or(1) > 0)
            })
            .collect()
    }
}

struct HitInfo {
    damage: i32,
    move_used: ChosenMove,
    miss: bool,
    crit: bool,
    eff: f64,
    hits: Option<Vec<i32>>,
}

/// Match `Adventure.Rt(u, x)` matchup score for `autoSwitch`.
fn matchup_score(
    battle: &mut ActiveBattle,
    u: &Mon,
    x: &Mon,
    ctx: &StatContext,
    data: &GameData,
) -> f64 {
    let key = (u.uid.clone(), u.id, u.level, u.rank, x.uid.clone(), x.id);
    if let Some(&v) = battle.rt_cache.get(&key) {
        return v;
    }
    let weather = battle.weather.as_deref();
    let is_night = battle.is_night;
    let ttc = |att_orig: &Mon, def_orig: &Mon, def_max_hp: f64| -> f64 {
        let mut att = att_orig.clone();
        att.status = StatusKind::None;
        let mut def = def_orig.clone();
        def.status = StatusKind::None;
        if att.id == DITTO_ID && def.id != DITTO_ID {
            att.id = def.id;
        }
        let os = choose_move(&att, &[&def], weather, is_night, ctx, data);
        let def_types = data.poke(def.id).map(|p| p.type_slice()).unwrap_or(&[]);
        let cs = if os.power <= 0.0 {
            0.0
        } else if os.typeless {
            1.0
        } else {
            data.type_eff(os.ty, def_types, false)
        };
        let pt = if cs > 0.0 {
            (calc_damage(&att, &def, os, cs, false, 0.925, weather, is_night, ctx, data) as f64)
                * os.acc
                / 100.0
        } else {
            0.0
        };
        if pt > 0.0 {
            (def_max_hp / pt).max(1.0)
        } else {
            1000.0
        }
    };
    let u_mhp = max_hp(u, ctx, data) as f64;
    let x_mhp = max_hp(x, ctx, data) as f64;
    let val = (ttc(x, u, u_mhp) / ttc(u, x, x_mhp)).log2();
    battle.rt_cache.insert(key, val);
    val
}

/// `Adventure.pt(slots_vec, desired_uids, max_slots)` — returns whether any mon was sent in.
fn fill_slots(slots: &mut Vec<String>, desired: &[String], max_slots: usize) -> (bool, Vec<String>) {
    let mut sent_any = false;
    let mut sent_out = Vec::new();
    if slots.len() < max_slots {
        slots.resize(max_slots, String::new());
    }
    for i in 0..max_slots {
        let cur = &slots[i];
        if !cur.is_empty() && desired.contains(cur) {
            continue;
        }
        let next = desired
            .iter()
            .find(|u| !slots.contains(u))
            .cloned()
            .unwrap_or_default();
        if next.is_empty() && cur.is_empty() {
            continue;
        }
        if !cur.is_empty() {
            sent_out.push(cur.clone());
        }
        if !next.is_empty() {
            sent_any = true;
        }
        slots[i] = next;
    }
    while slots.last().map(|s| s.is_empty()).unwrap_or(false) {
        slots.pop();
    }
    (sent_any, sent_out)
}

/// `Adventure.mn(battle)` — sends in allies and foes. Returns `(sent_any_uid, had_any_change)`.
fn sync_field(
    battle: &mut ActiveBattle,
    team: &mut [Mon],
    ctx: &StatContext,
    data: &GameData,
) -> (bool, bool) {
    let alive_enemy_idxs = battle.alive_enemies_indices();
    let foe_cap = battle.foe_slots;
    let active_foe_preview: Vec<Mon> = alive_enemy_idxs
        .iter()
        .take(foe_cap)
        .map(|&i| battle.enemies[i].clone())
        .collect();

    // Auto-switch sort `Le(Tn(), We, battle.allies)`
    let alive_ally_idxs: Vec<usize> = team
        .iter()
        .enumerate()
        .filter(|(_, m)| cur_hp(m, ctx, data) > 0)
        .map(|(i, _)| i)
        .collect();

    let mut scored: Vec<(usize, f64)> = alive_ally_idxs
        .iter()
        .enumerate()
        .map(|(orig_pos, &ti)| {
            let m = &team[ti];
            let score = if active_foe_preview.is_empty() {
                0.0
            } else {
                let sum: f64 = active_foe_preview
                    .iter()
                    .map(|f| matchup_score(battle, m, f, ctx, data))
                    .sum();
                sum / (active_foe_preview.len() as f64)
                    + if battle.allies.contains(&m.uid) {
                        0.1
                    } else {
                        0.0
                    }
            };
            (orig_pos, score)
        })
        .collect();

    scored.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });

    let desired_allies: Vec<String> = scored
        .iter()
        .take(battle.slots)
        .map(|&(pos, _)| team[alive_ally_idxs[pos]].uid.clone())
        .collect();

    let (ally_sent_uid, allies_out) = fill_slots(&mut battle.allies, &desired_allies, battle.slots);
    for out_uid in &allies_out {
        if let Some(m) = team.iter_mut().find(|m| m.uid == *out_uid) {
            m.confused = 0;
        }
    }

    let desired_foes: Vec<String> = alive_enemy_idxs
        .iter()
        .take(foe_cap)
        .map(|&i| battle.enemies[i].uid.clone())
        .collect();
    let (foe_sent_uid, foes_out) = fill_slots(&mut battle.foes, &desired_foes, foe_cap);

    let any_change = ally_sent_uid || foe_sent_uid || !allies_out.is_empty() || !foes_out.is_empty();
    if any_change {
        let allies_ref = &battle.allies;
        let foes_ref = &battle.foes;
        battle.queue.retain(|q| {
            if q.ally {
                allies_ref.contains(&q.uid)
            } else {
                foes_ref.contains(&q.uid)
            }
        });
    }
    (ally_sent_uid || foe_sent_uid, any_change)
}

/// `Adventure.qn(battle)` — build turn order queue by speed (with RNG tiebreak).
fn build_queue(
    battle: &mut ActiveBattle,
    team: &[Mon],
    ctx: &StatContext,
    data: &GameData,
    rng: &mut AwayDice,
) {
    let spe_of = |m: &Mon| -> f64 {
        let base = stats_of(m, false, ctx, data).spe;
        if m.status == StatusKind::Paralysis {
            base * 0.25
        } else {
            base
        }
    };
    let mut entries: Vec<(bool, String, f64)> = Vec::new();
    for uid in &battle.allies {
        if let Some(m) = team.iter().find(|m| m.uid == *uid && cur_hp(m, ctx, data) > 0) {
            entries.push((true, m.uid.clone(), spe_of(m)));
        }
    }
    for uid in &battle.foes {
        if let Some(e) = battle
            .enemies
            .iter()
            .find(|e| e.uid == *uid && e.hp.unwrap_or(1) > 0)
        {
            entries.push((false, e.uid.clone(), spe_of(e)));
        }
    }
    // Mirror V8 TimSort order for small arrays (<= 12 elements, insertion sort is identical to V8 TimSort's run-sort).
    for i in 1..entries.len() {
        let mut j = i;
        while j > 0 {
            let cmp = entries[j].2 - entries[j - 1].2;
            let swap = if cmp != 0.0 {
                cmp > 0.0
            } else {
                rng.next_f64() - 0.5 < 0.0
            };
            if swap {
                entries.swap(j, j - 1);
                j -= 1;
            } else {
                break;
            }
        }
    }
    battle.queue = entries
        .into_iter()
        .map(|(ally, uid, _)| QueueEntry { ally, uid })
        .collect();
}

/// `Adventure.In(att, foes)` — ally picks target enemy.
fn pick_ally_target(
    att: &Mon,
    foe_idxs: &[usize],
    enemies: &[Mon],
    weather: Option<&str>,
    is_night: bool,
    ctx: &StatContext,
    data: &GameData,
    rng: &mut AwayDice,
) -> usize {
    let mut best_i = foe_idxs[0];
    let mut best_score = -1.0_f64;
    for &fi in foe_idxs {
        let foe = &enemies[fi];
        let mut att_tmp;
        let a_ref = if att.id == DITTO_ID && foe.id != DITTO_ID {
            att_tmp = att.clone();
            att_tmp.id = foe.id;
            &att_tmp
        } else {
            att
        };
        let mv = choose_move(a_ref, &[foe], weather, is_night, ctx, data);
        let foe_types = data.poke(foe.id).map(|p| p.type_slice()).unwrap_or(&[]);
        let eff = if mv.typeless {
            1.0
        } else {
            data.type_eff(mv.ty, foe_types, false)
        };
        let hp = foe.hp.unwrap_or(1).max(1) as f64;
        let sc = mv.power.max(0.0) * eff / hp * (0.95 + rng.next_f64() * 0.1);
        if sc > best_score {
            best_score = sc;
            best_i = fi;
        }
    }
    best_i
}

/// `Adventure.Gn(battle, att, def, is_ally)` — find guaranteed KO move with highest acc.
fn find_ko_move(
    battle: &ActiveBattle,
    att_orig: &Mon,
    def: &Mon,
    is_ally: bool,
    ctx: &StatContext,
    data: &GameData,
) -> Option<(Mon, ChosenMove)> {
    let att = if att_orig.id == DITTO_ID && def.id != DITTO_ID {
        let mut c = att_orig.clone();
        c.id = def.id;
        c
    } else {
        att_orig.clone()
    };
    let p = data.poke(att.id)?;
    let def_hp = cur_hp(def, ctx, data);
    let def_types = data.poke(def.id)?.type_slice();
    let mult = if is_ally {
        1.0
    } else {
        battle.enemy_damage_mult(data)
    };
    let mut best: Option<ChosenMove> = None;
    for (lv, mid) in learn_of(&att, p, data) {
        if lv > att.level {
            continue;
        }
        let mv = &data.moves[mid as usize];
        if mv.blacklisted {
            continue;
        }
        let pw = move_power(mv, data);
        if pw <= 0.0 {
            continue;
        }
        let eff = data.type_eff(mv.ty, def_types, false);
        if eff == 0.0 {
            continue;
        }
        let acc = move_acc(mv, data);
        let chosen = ChosenMove {
            idx: mid,
            ty: mv.ty,
            cat: mv.cat,
            power: pw,
            acc,
            typeless: false,
        };
        let min_chosen = ChosenMove {
            power: min_power(mv, data),
            ..chosen
        };
        let qn = calc_damage(
            &att,
            def,
            min_chosen,
            eff,
            false,
            0.85,
            battle.weather.as_deref(),
            battle.is_night,
            ctx,
            data,
        );
        let dmg = if is_ally {
            qn
        } else {
            ((qn as f64) * mult).round().max(1.0) as i32
        };
        if dmg >= def_hp {
            let take = match best {
                None => true,
                Some(b) => acc > b.acc || (acc == b.acc && pw > b.power),
            };
            if take {
                best = Some(chosen);
            }
        }
    }
    best.map(|m| (att, m))
}

/// `Adventure.Xt(att, def, override_move, pity_owner)` — execute attack roll.
#[allow(clippy::too_many_arguments)]
fn roll_attack(
    att_orig: &Mon,
    def: &Mon,
    override_mv: Option<ChosenMove>,
    pity_flag: Option<&mut bool>,
    weather: Option<&str>,
    is_night: bool,
    ctx: &StatContext,
    data: &GameData,
    rng: &mut AwayDice,
) -> HitInfo {
    let mut att_clone;
    let att = if override_mv.is_none() && att_orig.id == DITTO_ID && def.id != DITTO_ID {
        att_clone = att_orig.clone();
        att_clone.id = def.id;
        &att_clone
    } else {
        att_orig
    };
    let mv = override_mv.unwrap_or_else(|| choose_move(att, &[def], weather, is_night, ctx, data));
    if mv.power <= 0.0 {
        return HitInfo {
            damage: 0,
            move_used: mv,
            miss: false,
            crit: false,
            eff: 1.0,
            hits: None,
        };
    }
    // Miss pity check
    if let Some(pity) = pity_flag {
        if *pity {
            *pity = false;
        } else if rng.next_f64() * 100.0 > mv.acc {
            *pity = true;
            return HitInfo {
                damage: 0,
                move_used: mv,
                miss: true,
                crit: false,
                eff: 1.0,
                hits: None,
            };
        }
    } else if rng.next_f64() * 100.0 > mv.acc {
        return HitInfo {
            damage: 0,
            move_used: mv,
            miss: true,
            crit: false,
            eff: 1.0,
            hits: None,
        };
    }
    let def_types = data.poke(def.id).map(|p| p.type_slice()).unwrap_or(&[]);
    let eff = if mv.typeless {
        1.0
    } else {
        data.type_eff(mv.ty, def_types, false)
    };
    if eff == 0.0 {
        return HitInfo {
            damage: 0,
            move_used: mv,
            miss: false,
            crit: false,
            eff: 0.0,
            hits: None,
        };
    }
    let multi = if mv.typeless {
        None
    } else {
        hit_powers(&data.moves[mv.idx as usize], data, rng)
    };
    if let Some(pws) = multi {
        let mut hits = Vec::with_capacity(pws.len());
        let mut any_crit = false;
        let mut total = 0i32;
        for pw in pws {
            let crit = rng.next_f64() < data.cfg.crit_chance;
            let roll = 0.85 + rng.next_f64() * 0.15;
            let sub_mv = ChosenMove { power: pw, ..mv };
            let d = calc_damage(att, def, sub_mv, eff, crit, roll, weather, is_night, ctx, data);
            if crit {
                any_crit = true;
            }
            total += d;
            hits.push(d);
        }
        HitInfo {
            damage: total,
            move_used: mv,
            miss: false,
            crit: any_crit,
            eff,
            hits: Some(hits),
        }
    } else {
        let crit = rng.next_f64() < data.cfg.crit_chance;
        let roll = 0.85 + rng.next_f64() * 0.15;
        let d = calc_damage(att, def, mv, eff, crit, roll, weather, is_night, ctx, data);
        HitInfo {
            damage: d,
            move_used: mv,
            miss: false,
            crit,
            eff,
            hits: None,
        }
    }
}

/// `Adventure.as(hit, mult)` — scale damage (per hit for multi-hit).
fn scale_hit(hit: &mut HitInfo, mult: f64) {
    if hit.damage == 0 {
        return;
    }
    if let Some(ref mut hs) = hit.hits {
        let mut total = 0;
        for d in hs.iter_mut() {
            *d = (((*d as f64) * mult).round() as i32).max(1);
            total += *d;
        }
        hit.damage = total;
    } else {
        hit.damage = (((hit.damage as f64) * mult).round() as i32).max(1);
    }
}

/// `Adventure.vs(hit, def)` — truncate multi-hit once target HP hits 0.
fn cap_multihit(hit: &mut HitInfo, def: &Mon, ctx: &StatContext, data: &GameData) {
    if hit.damage == 0 {
        return;
    }
    if let Some(ref mut hs) = hit.hits {
        let mut hp = cur_hp(def, ctx, data);
        let mut count = 0;
        while count < hs.len() && hp > 0 {
            hp -= hs[count];
            count += 1;
        }
        hs.truncate(count);
        hit.damage = hs.iter().sum();
    }
}

/// `Adventure.An(target, battle, status)` — status resistance multiplier.
fn status_resist_mult(target: &Mon, battle: &ActiveBattle, st: StatusKind, data: &GameData) -> f64 {
    let e_res = if target.elite > 0 {
        data.cfg.elite_resist.get(&target.elite).copied().unwrap_or(1.0)
    } else {
        1.0
    };
    let sr = if st.is_resist_tracked(&data.cfg.status_resist) {
        let n = battle.sr.get(&target.uid).copied().unwrap_or(0);
        data.cfg
            .status_resist
            .step
            .powi(n)
            .max(data.cfg.status_resist.floor)
    } else {
        1.0
    };
    e_res * sr
}

/// `STATUS.inflict` + `Adventure.Ya(battle, target, status)`.
fn inflict_status(
    battle: &mut ActiveBattle,
    target: &mut Mon,
    st: StatusKind,
    data: &GameData,
    rng: &mut AwayDice,
) {
    if st == StatusKind::Confusion {
        target.confused = 2 + (rng.next_f64() * 4.0).floor() as i32;
    } else {
        target.status = st;
        target.lost = 0;
        target.bit = 0;
        target.st_cap = None;
        if st == StatusKind::Sleep {
            target.sleep = 1 + (rng.next_f64() * 3.0).floor() as i32;
        }
    }
    // `Ya(battle, target, st)`
    if st.is_resist_tracked(&data.cfg.status_resist) {
        let count = battle.sr.entry(target.uid.clone()).or_insert(0);
        *count += 1;
        let na = *count as usize;
        if target.rage_max > 0 {
            let fade_slice: &[i32] = match st {
                StatusKind::Sleep => &data.cfg.boss_fade_sleep,
                StatusKind::Freeze => &data.cfg.boss_fade_freeze,
                StatusKind::Paralysis => &data.cfg.boss_fade_para,
                _ => &[],
            };
            if !fade_slice.is_empty() {
                let cap = fade_slice[na.min(fade_slice.len()) - 1];
                target.st_cap = Some(cap);
                if st == StatusKind::Sleep {
                    target.sleep = 1 + (rng.next_f64() * (cap as f64)).floor() as i32;
                }
            }
        }
    }
}

/// `Adventure.Is(mon)` — clear sleep/freeze lock and set boss lock cooldown.
fn clear_lock_status(mon: &mut Mon, data: &GameData) {
    mon.status = StatusKind::None;
    mon.sleep = 0;
    mon.lost = 0;
    mon.st_cap = None;
    if mon.rage_max > 0 {
        mon.lock_cd = data.cfg.boss_lock_cd + 1;
    }
}

/// `Adventure.Vn(battle, mon, is_ally)` — pre-action status check. Returns `skip`.
fn pre_action_status(
    battle: &mut ActiveBattle,
    mon: &mut Mon,
    is_ally: bool,
    ctx: &StatContext,
    data: &GameData,
    rng: &mut AwayDice,
) -> bool {
    if matches!(mon.status, StatusKind::Sleep | StatusKind::Freeze) && !is_ally && mon.rage_max > 0
    {
        let st = mon.status;
        let lost = mon.lost;
        let cap = mon.st_cap.unwrap_or(i32::MAX).min(data.cfg.boss_lock_max);
        let stays = lost < cap
            && if st == StatusKind::Sleep {
                lost < mon.sleep
            } else {
                rng.next_f64() >= data.cfg.thaw_chance
            };
        if stays {
            mon.lost = lost + 1;
            return true;
        }
        clear_lock_status(mon, data);
    } else if mon.status == StatusKind::Sleep {
        if mon.sleep > 0 {
            mon.sleep -= 1;
            return true;
        }
        mon.status = StatusKind::None;
        mon.sleep = 0;
    } else if mon.status == StatusKind::Freeze {
        if rng.next_f64() >= data.cfg.thaw_chance {
            return true;
        }
        mon.status = StatusKind::None;
    } else if mon.status == StatusKind::Paralysis {
        mon.bit += 1;
        if rng.next_f64() < data.cfg.full_para_chance {
            return true;
        }
    }

    if mon.confused > 0 {
        mon.confused -= 1;
        if mon.confused <= 0 {
            mon.confused = 0;
        } else if rng.next_f64() < data.cfg.confusion_self_hit {
            let st = stats_of(mon, false, ctx, data);
            let lv = eff_level(mon, ctx) as f64;
            let dmg = (((2.0 * lv / 5.0 + 2.0) * 40.0 * st.atk / st.def / 50.0 + 2.0).floor() as i32)
                .max(1);
            battle.calm = 0;
            let new_hp = (cur_hp(mon, ctx, data) - dmg).max(0);
            mon.hp = Some(new_hp);
            return true;
        }
    }
    false
}

/// `Adventure.Xn(battle, mon, is_ally)` — end-of-turn DOT / paralysis expiration.
fn post_action_status(
    battle: &mut ActiveBattle,
    mon: &mut Mon,
    is_ally: bool,
    ctx: &StatContext,
    data: &GameData,
) {
    if mon.status == StatusKind::Paralysis {
        let cap = mon.st_cap.unwrap_or(data.cfg.status_para_turns);
        if cap > 0 && mon.bit >= cap {
            mon.status = StatusKind::None;
            mon.bit = 0;
            mon.st_cap = None;
        }
        return;
    }
    if !matches!(mon.status, StatusKind::Burn | StatusKind::Poison) {
        return;
    }
    let is_boss_foe = !is_ally && (battle.is_boss || mon.rage_max > 0);
    let div = if is_boss_foe {
        if mon.elite > 0 {
            data.cfg
                .elite_hurt
                .get(&mon.elite)
                .copied()
                .unwrap_or(data.cfg.boss_hurt)
        } else {
            data.cfg.boss_hurt
        }
    } else {
        8.0
    };
    let mhp = max_hp(mon, ctx, data);
    let dmg = (((mhp as f64) / div).floor() as i32).max(1);
    battle.calm = 0;
    let new_hp = (cur_hp(mon, ctx, data) - dmg).max(0);
    mon.hp = Some(new_hp);
    mon.bit += 1;
    let dot_turns = if is_boss_foe {
        data.cfg.boss_dot_turns
    } else {
        data.cfg.status_dot_turns
    };
    if dot_turns > 0 && mon.bit >= dot_turns && new_hp > 0 {
        mon.status = StatusKind::None;
        mon.bit = 0;
    }
}

/// Apply drain `So(att, hit, before_hp)`.
fn apply_drain(att: &mut Mon, hit: &HitInfo, before_hp: i32, ctx: &StatContext, data: &GameData) {
    let drain = data.moves[hit.move_used.idx as usize].drain;
    let dealt = hit.damage.min(before_hp);
    if drain <= 0.0 || dealt <= 0 || cur_hp(att, ctx, data) <= 0 {
        return;
    }
    let mhp = max_hp(att, ctx, data);
    let chp = cur_hp(att, ctx, data);
    let heal = (((mhp as f64) * drain).ceil() as i32).max(1).min(mhp - chp);
    if heal > 0 {
        att.hp = Some(chp + heal);
    }
}

/// Apply secondary move status effect on target after damaging hit.
fn apply_secondary_status(
    battle: &mut ActiveBattle,
    target: &mut Mon,
    mv: ChosenMove,
    data: &GameData,
    rng: &mut AwayDice,
) {
    if target.status == StatusKind::Freeze
        && data.type_by_name.get("fire").copied() == Some(mv.ty)
    {
        clear_lock_status(target, data);
    }
    let eff_opt = data.moves[mv.idx as usize].status_effect;
    if let Some((raw_kind, _raw_ch, capped_ch)) = eff_opt {
        // `STATUS.effectOf` resolves `"tri"` via `Game.random()` BEFORE chance roll!
        let st_kind = if raw_kind == StatusKind::Tri {
            let pick = (rng.next_f64() * 3.0).floor() as usize;
            match pick {
                0 => StatusKind::Burn,
                1 => StatusKind::Paralysis,
                _ => StatusKind::Freeze,
            }
        } else {
            raw_kind
        };
        // CRITICAL: JS evaluates `la() * 100 < fs.chance * An(...) && canGet(...)` left-to-right!
        let roll = rng.next_f64() * 100.0;
        let thresh = capped_ch * status_resist_mult(target, battle, st_kind, data);
        if roll < thresh && can_get_status(target, st_kind, data) {
            inflict_status(battle, target, st_kind, data, rng);
        }
    }
}

/// Single-target attack `wo(battle, att, def, is_ally)`.
/// Returns `(dealt_damage_to_target, target_uid)`.
fn execute_single_attack(
    battle: &mut ActiveBattle,
    att: &mut Mon,
    def: &mut Mon,
    is_ally: bool,
    ctx: &StatContext,
    data: &GameData,
    rng: &mut AwayDice,
) -> (i32, u16) {
    let ko_opt = find_ko_move(battle, att, def, is_ally, ctx, data);
    let st_opt = if ko_opt.is_none() {
        pick_status_move(att, def, data)
    } else {
        None
    };

    if let Some((mid, st_kind, st_chance)) = st_opt {
        let mut att_tmp;
        let a_ref = if att.id == DITTO_ID && def.id != DITTO_ID {
            att_tmp = att.clone();
            att_tmp.id = def.id;
            &att_tmp
        } else {
            &*att
        };
        let use_st = rng.next_f64() < data.cfg.status_move_chance
            || choose_move(a_ref, &[def], battle.weather.as_deref(), battle.is_night, ctx, data)
                .typeless;
        if use_st {
            let def_types = data.poke(def.id).map(|p| p.type_slice()).unwrap_or(&[]);
            let mv_ty = data.moves[mid as usize].ty;
            if data.type_eff(mv_ty, def_types, true) != 0.0 {
                let roll = rng.next_f64() * 100.0;
                let thresh = st_chance * status_resist_mult(def, battle, st_kind, data);
                if roll < thresh {
                    inflict_status(battle, def, st_kind, data, rng);
                    battle.calm = 0;
                }
            }
            return (0, mid);
        }
    }

    let mut hit = if let Some((ko_att, ko_mv)) = ko_opt {
        roll_attack(
            &ko_att,
            def,
            Some(ko_mv),
            Some(&mut att.miss_pity),
            battle.weather.as_deref(),
            battle.is_night,
            ctx,
            data,
            rng,
        )
    } else {
        let mut pity = att.miss_pity;
        let h = roll_attack(
            att,
            def,
            None,
            Some(&mut pity),
            battle.weather.as_deref(),
            battle.is_night,
            ctx,
            data,
            rng,
        );
        att.miss_pity = pity;
        h
    };

    if !is_ally {
        let mult = battle.enemy_damage_mult(data);
        scale_hit(&mut hit, mult);
    }
    if hit.damage > 0 {
        battle.calm = 0;
    }
    cap_multihit(&mut hit, def, ctx, data);
    let before_hp = cur_hp(def, ctx, data);
    def.hp = Some((before_hp - hit.damage).max(0));
    apply_drain(att, &hit, before_hp, ctx, data);
    if hit.damage > 0 && cur_hp(def, ctx, data) > 0 {
        apply_secondary_status(battle, def, hit.move_used, data, rng);
    }
    (hit.damage, hit.move_used.idx)
}

/// Boss rage / riposte `qo(battle, damaged_foe_uid)`.
fn execute_boss_riposte(
    battle: &mut ActiveBattle,
    team: &mut [Mon],
    damaged_foe_uid: &str,
    ctx: &StatContext,
    data: &GameData,
    rng: &mut AwayDice,
) {
    let foe_idx = match battle
        .active_foe_indices()
        .into_iter()
        .find(|&i| battle.enemies[i].rage_max > 0)
    {
        Some(i) => i,
        None => return,
    };
    if battle.enemies[foe_idx].uid != damaged_foe_uid {
        return;
    }
    let st = battle.enemies[foe_idx].status;
    if matches!(st, StatusKind::Sleep | StatusKind::Freeze) {
        return;
    }
    if st == StatusKind::Paralysis && rng.next_f64() < data.cfg.boss_para_block {
        return;
    }

    battle.enemies[foe_idx].rage =
        (battle.enemies[foe_idx].rage + 1).min(battle.enemies[foe_idx].rage_max);
    let full = battle.enemies[foe_idx].rage >= battle.enemies[foe_idx].rage_max;

    let alive_ally_idxs: Vec<usize> = battle
        .allies
        .iter()
        .filter_map(|uid| {
            team.iter()
                .position(|m| m.uid == *uid && cur_hp(m, ctx, data) > 0)
        })
        .collect();
    if alive_ally_idxs.is_empty() {
        return;
    }

    let lz: Option<&LegendZoneEntry> = battle.zone_id.and_then(|zid| data.legend_zones.get(&zid));
    let burst_override = lz.and_then(|z| z.burst);
    let counter_override = lz.and_then(|z| z.counter);
    let weather = battle.weather.as_deref();
    let is_night = battle.is_night;
    let base_enemy_mult = data.cfg.enemy_damage_static * battle.power;

    let targets_to_hit: Vec<(usize, f64)> = if full {
        battle.enemies[foe_idx].rage = 0;
        alive_ally_idxs
            .iter()
            .map(|&ai| (ai, data.cfg.legend_burst))
            .collect()
    } else {
        let pick = alive_ally_idxs[rng.pick_idx(alive_ally_idxs.len())];
        vec![(pick, data.cfg.legend_counter)]
    };

    // Snapshot alive allies for `gn(We, xt)` if burst is AoE
    let ally_refs_owned: Vec<Mon> = alive_ally_idxs.iter().map(|&i| team[i].clone()).collect();

    for (ai, fs_mult) in targets_to_hit {
        let target_types = data.poke(team[ai].id).map(|p| p.type_slice()).unwrap_or(&[]);
        let burst_immune = burst_override
            .map(|b| data.type_eff(data.moves[b as usize].ty, target_types, true) == 0.0)
            .unwrap_or(false);
        let boss_mon = &battle.enemies[foe_idx];
        let mv = if full {
            if let Some(b) = burst_override {
                if !burst_immune {
                    riposte_move(boss_mon, Some(&team[ai]), Some(b), weather, is_night, ctx, data)
                } else {
                    choose_move(boss_mon, &[&team[ai]], weather, is_night, ctx, data)
                }
            } else {
                let refs: Vec<&Mon> = ally_refs_owned.iter().collect();
                choose_move(boss_mon, &refs, weather, is_night, ctx, data)
            }
        } else if counter_override.is_some() || battle.zone_id.is_none() {
            riposte_move(
                boss_mon,
                Some(&team[ai]),
                counter_override,
                weather,
                is_night,
                ctx,
                data,
            )
        } else {
            zone_counter_move(boss_mon, &team[ai], weather, is_night, ctx, data)
        };

        let mut pity = battle.enemies[foe_idx].miss_pity;
        let mut hit = roll_attack(
            &battle.enemies[foe_idx],
            &team[ai],
            Some(mv),
            Some(&mut pity),
            weather,
            is_night,
            ctx,
            data,
            rng,
        );
        battle.enemies[foe_idx].miss_pity = pity;
        if hit.damage > 0 {
            scale_hit(&mut hit, base_enemy_mult * fs_mult);
            battle.calm = 0;
        }
        cap_multihit(&mut hit, &team[ai], ctx, data);
        let before = cur_hp(&team[ai], ctx, data);
        team[ai].hp = Some((before - hit.damage).max(0));
    }
}

/// Evolve wild species by level (`Adventure.xe`).
fn evolve_wild(mut id: i32, level: i32, allow_item: bool, dex_max: i32, data: &GameData) -> i32 {
    loop {
        let next = data.evolutions.get(&id).and_then(|edges| {
            edges.iter().find(|e| {
                let in_dex = data.poke(e.to).map(|p| p.num <= dex_max).unwrap_or(false);
                if !in_dex {
                    return false;
                }
                match e.level {
                    Some(req) => req <= level,
                    None => allow_item && level >= data.cfg.trainer_item_evo_level,
                }
            })
        });
        match next {
            Some(edge) => id = edge.to,
            None => return id,
        }
    }
}

/// Round a non-negative `f64` identically to JS `Math.round(x)` (halfway toward +inf).
#[inline]
fn js_round(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

/// Exact port of `Game.gainXp(mon, amount)` (`xn`).
fn gain_xp(m: &mut Mon, amount: f64, xp: &XpTracker, ctx: &StatContext, data: &GameData) {
    if m.level >= xp.level_cap {
        return;
    }
    let prev_hp = cur_hp(m, ctx, data);
    let prev_max = max_hp(m, ctx, data);
    m.xp += js_round(amount.max(0.0));
    let mut levels = 0;
    while m.level < xp.level_cap {
        let need = data.xp_for_next(m.level, m.rank, &xp.xp_region);
        if need <= 0 || m.xp < need {
            break;
        }
        m.xp -= need;
        m.level += 1;
        levels += 1;
    }
    if m.level >= xp.level_cap {
        m.xp = 0;
    }
    if levels > 0 && m.hp.is_some() {
        let new_max = max_hp(m, ctx, data);
        m.hp = Some(if prev_hp > 0 {
            prev_hp + (new_max - prev_max)
        } else {
            0
        });
    }
}

/// Award KO XP for any enemy in `b.enemies` that dropped to 0 HP and has not yet granted XP.
fn award_ko_xp(
    b: &mut ActiveBattle,
    team: &mut [Mon],
    xp: &mut XpTracker,
    ctx: &StatContext,
    data: &GameData,
) {
    if !xp.enabled || b.elite > 0 || b.is_raid {
        return;
    }
    let nt = b.kind == BattleKind::Trainer || b.kind == BattleKind::Gym;
    for ei in 0..b.enemies.len() {
        if ei >= b.xp_awarded.len() || b.xp_awarded[ei] {
            continue;
        }
        if b.enemies[ei].hp.unwrap_or(1) > 0 {
            continue;
        }
        b.xp_awarded[ei] = true;
        let foe_id = b.enemies[ei].id;
        let foe_lv = b.enemies[ei].level;
        let low_mult = if foe_lv < data.xp_cfg.xp_low_below {
            let denom = (data.xp_cfg.xp_low_below - 2).max(1) as f64;
            let frac = ((data.xp_cfg.xp_low_below - foe_lv) as f64 / denom).min(1.0);
            1.0 + (data.xp_cfg.xp_low_max - 1.0) * frac
        } else {
            1.0
        };
        let base_exp = data
            .base_exp
            .get(&foe_id)
            .copied()
            .unwrap_or(data.xp_cfg.xp_base_ref);
        let league_mult = if b.is_league {
            data.xp_cfg
                .league_trainer_xp
                .get(&xp.fight_reg)
                .copied()
                .unwrap_or(1.0)
        } else {
            1.0
        };
        let ht = low_mult
            * data.level_xp(foe_lv)
            / data.xp_cfg.xp_wins_per_level
            * (base_exp / data.xp_cfg.xp_base_ref).sqrt()
            * if nt { 1.5 } else { 1.0 }
            * league_mult;

        for m in team.iter_mut() {
            if !m.mine {
                continue;
            }
            let active = b.allies.iter().any(|u| u == &m.uid);
            let is_buddy = xp.buddy_uid.as_deref() == Some(m.uid.as_str());
            let qn = ht
                * if active { data.xp_cfg.xp_active_bonus } else { 1.0 }
                * if is_buddy { data.xp_cfg.buddy_xp_mult } else { 1.0 }
                * xp.xp_buff_mult;
            gain_xp(m, qn, xp, ctx, data);
        }

        // Exact port of `buddyKo()` (`Qt()`) when buddy is in the team
        if let Some(ref buid) = xp.buddy_uid.clone() {
            if let Some(bm) = team.iter_mut().find(|m| m.mine && &m.uid == buid) {
                xp.buddy_ko += 1;
                let need = data.buddy_ko_need(bm.id, bm.level);
                if xp.buddy_ko >= need {
                    xp.buddy_ko = 0;
                    if bm.level < xp.level_cap {
                        let candy_xp =
                            js_round(data.level_xp(bm.level) * data.xp_cfg.candy_level_share) as f64;
                        gain_xp(bm, candy_xp, xp, ctx, data);
                    }
                }
            }
        }
    }
}

/// Exact port of victory-side RNG after a KO wipe (`la()` coin / catch stubs).
/// Trainer coin roll is gated on `casino_ok` matching game `_t()` short-circuit.
fn post_victory_rng(b: &ActiveBattle, rng: &mut AwayDice, casino_ok: bool) {
    if b.kind == BattleKind::Trainer && b.elite == 0 && !b.is_boss && !b.is_raid {
        if casino_ok {
            let _ = rng.next_f64(); // `hn()` / `la() < COINS.trainerChance`
        }
    } else if b.kind == BattleKind::Wild && b.zone_id.is_none() && !b.is_boss && !b.is_raid {
        // `sim.js:trialInSandbox` sets `b.rate = 0` (not `nocatch`) on story wilds,
        // so `tn(x)` runs with `xt = 0` and `Ht = la` (non-shiny), consuming 1 RNG roll.
        let _ = rng.next_f64();
    }
}

fn total_xp_gained(team: &[Mon], xp: &XpTracker, data: &GameData) -> Option<i64> {
    if !xp.enabled {
        return None;
    }
    let mut total = 0i64;
    for (idx, &(lv0, xp0)) in xp.initial.iter().enumerate() {
        if let Some(m) = team.get(idx) {
            if m.level > lv0 || (m.level == lv0 && m.xp > xp0) {
                let mut sum = m.xp - xp0;
                for l in lv0..m.level {
                    sum += data.xp_for_next(l, m.rank, &xp.xp_region).max(0);
                }
                total += sum.max(0);
            }
        }
    }
    Some(total)
}

/// Build evolution chain `B(id, lv, dex_max, item_ok)` up to 3 stages.
fn evo_chain(mut id: i32, lv: i32, dex_max: i32, item_ok: bool, data: &GameData) -> Vec<i32> {
    let mut out = vec![id];
    while out.len() < 3 {
        let next = data.evolutions.get(&id).and_then(|edges| {
            edges.iter().find(|e| {
                let base_to = data.poke(e.to).map(|p| p.base_id).unwrap_or(e.to);
                let ok_dex = base_to <= dex_max;
                let ok_lv = match e.level {
                    Some(req) => req <= lv,
                    None => item_ok && lv >= data.xp_cfg.trainer_item_evo_level,
                };
                ok_dex && ok_lv
            })
        });
        match next {
            Some(edge) => {
                id = edge.to;
                out.push(id);
            }
            None => break,
        }
    }
    out
}

/// Exact port of `fe(chain, asc)` using `STAGE_ODDS`.
fn roll_evo_stage(chain: &[i32], asc: bool, data: &GameData, rng: &mut AwayDice) -> i32 {
    if chain.is_empty() {
        return 1;
    }
    let len = chain.len().min(data.xp_cfg.stage_odds.len());
    let mut weights: Vec<f64> = data.xp_cfg.stage_odds[..len].to_vec();
    if !asc {
        weights.reverse();
    }
    let sum: f64 = weights.iter().sum();
    let mut roll = rng.next_f64();
    for (i, &w) in weights.iter().enumerate() {
        roll -= w / sum.max(1e-9);
        if roll < 0.0 {
            return chain[i];
        }
    }
    *chain.last().unwrap()
}

/// Exact port of `pe(id, node)` (walk prevo while outside `node.dex`).
fn clamp_node_dex(mut id: i32, node_dex: Option<(i32, i32)>, data: &GameData) -> i32 {
    let Some((lo, hi)) = node_dex else {
        return id;
    };
    let mut guard = 0;
    while id < lo || id > hi {
        match data.prevo.get(&id) {
            Some(&prev) => {
                id = prev;
                guard += 1;
                if guard > 8 {
                    break;
                }
            }
            None => break,
        }
    }
    id
}

/// Exact port of `ve(pool, next_f64)`.
fn pick_from_pool<F: FnMut() -> f64>(pool: &[WildPoolEntry], mut next: F) -> (i32, i32) {
    let total_w: f64 = pool.iter().map(|e| e.w).sum();
    let mut roll = next() * total_w;
    let mut picked = &pool[0];
    for e in pool {
        roll -= e.w;
        if roll <= 0.0 {
            picked = e;
            break;
        }
    }
    let lv = picked.min + (next() * ((picked.max - picked.min + 1) as f64)).floor() as i32;
    (picked.id, lv)
}

/// Exact port of `STORY.trainerName(cls)` RNG consumption.
fn consume_trainer_name_rng(is_f: bool, is_duo: bool, data: &GameData, rng: &mut AwayDice) {
    let n = if is_f {
        data.trainer_names_f_len.max(1)
    } else {
        data.trainer_names_len.max(1)
    };
    if !is_duo {
        let _ = rng.pick_idx(n);
    } else {
        let a = rng.pick_idx(n);
        let mut b = rng.pick_idx(n);
        let mut guard = 0;
        while b == a && n > 1 && guard < 16 {
            b = rng.pick_idx(n);
            guard += 1;
        }
    }
}

/// Build the battle state for a node (`Adventure.Wa` + `ma` + `jn`).
fn start_node_battle(
    node: &StagedNode,
    team: &mut [Mon],
    reg: &str,
    ctx: &StatContext,
    data: &GameData,
    rng: &mut AwayDice,
    xp: &mut XpTracker,
) -> Option<ActiveBattle> {
    match &node.kind {
        NodeKind::Heal => {
            for m in team.iter_mut() {
                m.hp = Some(max_hp(m, ctx, data));
                m.status = StatusKind::None;
                m.sleep = 0;
                m.confused = 0;
                m.bit = 0;
                m.lost = 0;
                m.st_cap = None;
            }
            None
        }
        NodeKind::WildWay {
            zone_id,
            dex_max,
            lv_min,
            lv_max,
        } => {
            let z = data.legend_zones.get(zone_id)?;
            let pool = if node.is_night {
                &z.wild_pool_night
            } else {
                &z.wild_pool_day
            };
            if pool.is_empty() {
                return None;
            }
            // `ve(pool, rng)`
            let total_w: f64 = pool.iter().map(|e| e.w).sum();
            let mut roll = rng.next_f64() * total_w;
            let mut picked = &pool[0];
            for e in pool {
                roll -= e.w;
                if roll <= 0.0 {
                    picked = e;
                    break;
                }
            }
            let lv = picked.min + (rng.next_f64() * ((picked.max - picked.min + 1) as f64)).floor() as i32;
            let _ = (lv_min, lv_max);
            let id = evolve_wild(picked.id, lv, true, *dex_max, data);
            // `fs = "r" + Math.floor(Ht() * 1e9)` consumes 1 RNG call
            let _ = rng.next_f64();
            // `Fs(id, lv, false)` calls `Te()` uid which consumes 1 RNG call!
            let _ = rng.next_f64();
            let mut enemy = Mon::new_foe(format!("w{}", rng.calls), id, lv, false);
            enemy.hp = Some(max_hp(&enemy, ctx, data));
            let mut b = ActiveBattle {
                kind: BattleKind::Wild,
                enemies: vec![enemy],
                slots: 1,
                foe_slots: 1,
                allies: Vec::new(),
                foes: Vec::new(),
                queue: Vec::new(),
                turn: 0,
                calm: 0,
                zone_id: Some(*zone_id),
                elite: 0,
                is_boss: false,
                is_raid: false,
                is_league: false,
                chapter_boss: false,
                power: 1.0,
                hp_power: 1.0,
                gym_power: 1.0,
                xp_awarded: vec![false],
                sr: HashMap::new(),
                rt_cache: HashMap::new(),
                weather: node.weather.clone(),
                is_night: node.is_night,
            };
            init_battle(&mut b, team, ctx, data, rng);
            Some(b)
        }
        NodeKind::StoryWild {
            ch: _,
            dex_max,
            node_dex,
            wild_pool,
            mythical,
            indoor,
            level_cap,
        } => {
            if wild_pool.is_empty() {
                return None;
            }
            // Exact port of `Adventure.step` `x.type === "wild"` for normal story routes
            let dt = xp.wild_count;
            xp.wild_count += 1;
            let dt_str = dt.to_string();
            let mut sp_i = 0u32;
            let mut next_ht = || {
                let v = fixed_roll(&xp.trainer_key, "wildsp", &dt_str, sp_i, data.fo);
                sp_i += 1;
                v
            };
            let (mut id, mut lv, is_myth) = if let Some((mid, mlv)) = *mythical {
                if next_ht() < data.xp_cfg.mew_chance {
                    (mid, mlv, true)
                } else {
                    let (pid, plv) = pick_from_pool(wild_pool, &mut next_ht);
                    (pid, plv, false)
                }
            } else {
                let (pid, plv) = pick_from_pool(wild_pool, &mut next_ht);
                (pid, plv, false)
            };
            // `K(id, lv, ch)`
            let chain = evo_chain(id, lv, *dex_max, false, data);
            id = roll_evo_stage(&chain, true, data, rng);
            id = clamp_node_dex(id, *node_dex, data);
            if !is_myth && *level_cap > 0 {
                lv = lv.min(*level_cap);
            }
            // `Fs(id, lv, shiny)` consumes 1 RNG call for uid (`Te()`)
            let _ = rng.next_f64();
            let mut enemy = Mon::new_foe(format!("sw{}", rng.calls), id, lv, false);
            enemy.hp = Some(max_hp(&enemy, ctx, data));
            if node.is_night
                && !*indoor
                && data.xp_cfg.diurnal_ids.contains(&id)
                && rng.next_f64() < data.xp_cfg.night_sleep
            {
                enemy.status = StatusKind::Sleep;
                enemy.sleep = 2;
            }
            let mut b = ActiveBattle {
                kind: BattleKind::Wild,
                enemies: vec![enemy],
                slots: 1,
                foe_slots: 1,
                allies: Vec::new(),
                foes: Vec::new(),
                queue: Vec::new(),
                turn: 0,
                calm: 0,
                zone_id: None,
                elite: 0,
                is_boss: false,
                is_raid: false,
                is_league: false,
                chapter_boss: false,
                power: 1.0,
                hp_power: 1.0,
                gym_power: 1.0,
                xp_awarded: vec![false],
                sr: HashMap::new(),
                rt_cache: HashMap::new(),
                weather: node.weather.clone(),
                is_night: node.is_night,
            };
            init_battle(&mut b, team, ctx, data, rng);
            Some(b)
        }
        NodeKind::StoryTrainerGen {
            ch,
            first_chapter,
            ace,
            dex_max,
            node_dex,
            class_pools,
            size_fixed,
            gym_trainer,
            league,
            has_lv,
            power,
            rank,
            stat_mult,
        } => {
            if class_pools.is_empty() {
                return None;
            }
            let cp = &class_pools[rng.pick_idx(class_pools.len())];
            if cp.pool.is_empty() {
                return None;
            }
            let dt = match size_fixed {
                Some(sz) => *sz,
                None if *gym_trainer => 1,
                None => {
                    let hi = ((ch - first_chapter).max(0) / 2 + 1).min(2);
                    (1 + rng.rand_int(0, hi)) as usize
                }
            };
            let ht_cap = (ace + data.xp_cfg.level_cap_margin).min(data.cfg.max_level);
            let mut enemies = Vec::with_capacity(dt);
            for idx in 0..dt {
                let (base_id, base_lv) = pick_from_pool(&cp.pool, || rng.next_f64());
                let bonus = if *gym_trainer || *league {
                    0
                } else {
                    rng.rand_int(
                        data.xp_cfg.trainer_level_bonus[0],
                        data.xp_cfg.trainer_level_bonus[1],
                    )
                };
                let pt_lv = (base_lv + bonus).min(ht_cap).min(data.cfg.max_level);
                let mut sp_id = if *has_lv {
                    if pt_lv >= data.xp_cfg.trainer_item_evo_level {
                        let chain = evo_chain(base_id, pt_lv, *dex_max, true, data);
                        roll_evo_stage(&chain, false, data, rng)
                    } else if rng.next_f64() < data.xp_cfg.trainer_evolved_chance {
                        evolve_wild(base_id, pt_lv, true, *dex_max, data)
                    } else {
                        base_id
                    }
                } else {
                    base_id
                };
                sp_id = clamp_node_dex(sp_id, *node_dex, data);
                let _ = rng.next_f64(); // `Fs()` uid `Te()`
                let mut e = Mon::new_foe(format!("st{}", idx), sp_id, pt_lv, false);
                if *rank > 0 {
                    e.rank = *rank;
                }
                if *stat_mult > 1.0 {
                    e.stat_mult = *stat_mult;
                }
                e.hp = Some(max_hp(&e, ctx, data));
                enemies.push(e);
            }
            consume_trainer_name_rng(cp.f, cp.duo, data, rng);
            let slots = if enemies.len() >= 3
                && data.cfg.triple_regions.iter().any(|r| r == reg)
                && rng.next_f64() < data.cfg.triple_chance
            {
                3
            } else if enemies.len() >= 2 && rng.next_f64() < data.cfg.double_chance {
                2
            } else {
                1
            };
            let xp_awarded = vec![false; enemies.len()];
            let mut b = ActiveBattle {
                kind: BattleKind::Trainer,
                enemies,
                slots,
                foe_slots: slots.min(3),
                allies: Vec::new(),
                foes: Vec::new(),
                queue: Vec::new(),
                turn: 0,
                calm: 0,
                zone_id: None,
                elite: 0,
                is_boss: false,
                is_raid: false,
                is_league: *league,
                chapter_boss: false,
                power: *power,
                hp_power: *power,
                gym_power: 1.0,
                xp_awarded,
                sr: HashMap::new(),
                rt_cache: HashMap::new(),
                weather: node.weather.clone(),
                is_night: node.is_night,
            };
            init_battle(&mut b, team, ctx, data, rng);
            Some(b)
        }
        NodeKind::StaticBoss {
            foe_id,
            level,
            shiny,
            zone_id,
            elite,
            chroma: _,
            power,
            hp_power,
            is_boss,
            is_raid,
            mega_raid_key,
        } => {
            // `Fs(...)` calls `Te()` -> 1 RNG call
            let _ = rng.next_f64();
            let mut enemy = Mon::new_foe("boss0".to_string(), *foe_id, *level, *shiny);
            if *elite > 0 {
                enemy.rank = *elite;
                enemy.elite = *elite;
            }
            let aura = if (zone_id.is_some() && *elite == 0) || mega_raid_key.is_some() {
                rank_aura(team, data)
            } else {
                1.0
            };
            enemy.aura = aura;
            let eff_power = *power * aura * aura;
            let eff_hp_power = *hp_power * aura;
            if zone_id.is_some() || *is_raid || mega_raid_key.is_some() {
                enemy.rage = 0;
                enemy.rage_max = data.cfg.legend_rage;
            }
            let kind = if mega_raid_key.is_some() {
                BattleKind::Wild
            } else {
                BattleKind::Static
            };
            let slots = if *is_boss || kind == BattleKind::Static {
                data.cfg.team_size
            } else {
                1
            };
            let mut b = ActiveBattle {
                kind,
                enemies: vec![enemy],
                slots,
                foe_slots: slots.min(3),
                allies: Vec::new(),
                foes: Vec::new(),
                queue: Vec::new(),
                turn: 0,
                calm: 0,
                zone_id: *zone_id,
                elite: *elite,
                is_boss: *is_boss,
                is_raid: *is_raid,
                is_league: false,
                chapter_boss: true,
                power: eff_power,
                hp_power: eff_hp_power,
                gym_power: 1.0,
                xp_awarded: vec![false],
                sr: HashMap::new(),
                rt_cache: HashMap::new(),
                weather: node.weather.clone(),
                is_night: node.is_night,
            };
            init_battle(&mut b, team, ctx, data, rng);
            Some(b)
        }
        NodeKind::GymBattle {
            leader: _,
            double,
            power,
            elite,
            team: foe_team,
        } => {
            let mut enemies = Vec::with_capacity(foe_team.len());
            for (idx, &(fid, flv)) in foe_team.iter().enumerate() {
                let _ = rng.next_f64(); // `Te()` uid inside `makeMon`
                let mut e = Mon::new_foe(format!("g{}", idx), fid, flv, false);
                if *elite > 0 {
                    e.rank = *elite;
                    e.elite = *elite;
                }
                e.hp = Some(max_hp(&e, ctx, data));
                enemies.push(e);
            }
            let slots = if *double && enemies.len() >= 2 { 2 } else { 1 };
            let xp_awarded = vec![false; enemies.len()];
            let mut b = ActiveBattle {
                kind: BattleKind::Gym,
                enemies,
                slots,
                foe_slots: slots.min(3),
                allies: Vec::new(),
                foes: Vec::new(),
                queue: Vec::new(),
                turn: 0,
                calm: 0,
                zone_id: None,
                elite: *elite,
                is_boss: false,
                is_raid: false,
                is_league: false,
                chapter_boss: true,
                power: 1.0,
                hp_power: 1.0,
                gym_power: *power,
                xp_awarded,
                sr: HashMap::new(),
                rt_cache: HashMap::new(),
                weather: node.weather.clone(),
                is_night: node.is_night,
            };
            init_battle(&mut b, team, ctx, data, rng);
            Some(b)
        }
        NodeKind::TrainerBattle {
            team: foe_team,
            power,
            rank,
            stat_mult,
            league,
        } => {
            let mut enemies = Vec::with_capacity(foe_team.len());
            for (idx, &(fid, flv, r)) in foe_team.iter().enumerate() {
                let _ = rng.next_f64(); // `Te()` uid inside `makeMon`
                let mut e = Mon::new_foe(format!("t{}", idx), fid, flv, false);
                if r > 0 {
                    e.rank = r;
                } else if *rank > 0 {
                    e.rank = *rank;
                }
                if *stat_mult > 1.0 {
                    e.stat_mult = *stat_mult;
                }
                e.hp = Some(max_hp(&e, ctx, data));
                enemies.push(e);
            }
            // `Mt("trainer", enemies.len(), false, reg)`
            let slots = if enemies.len() >= 3
                && data.cfg.triple_regions.iter().any(|r| r == reg)
                && rng.next_f64() < data.cfg.triple_chance
            {
                3
            } else if enemies.len() >= 2 && rng.next_f64() < data.cfg.double_chance {
                2
            } else {
                1
            };
            let xp_awarded = vec![false; enemies.len()];
            let mut b = ActiveBattle {
                kind: BattleKind::Trainer,
                enemies,
                slots,
                foe_slots: slots.min(3),
                allies: Vec::new(),
                foes: Vec::new(),
                queue: Vec::new(),
                turn: 0,
                calm: 0,
                zone_id: None,
                elite: 0,
                is_boss: false,
                is_raid: false,
                is_league: *league,
                chapter_boss: false,
                power: *power,
                hp_power: *power,
                gym_power: 1.0,
                xp_awarded,
                sr: HashMap::new(),
                rt_cache: HashMap::new(),
                weather: node.weather.clone(),
                is_night: node.is_night,
            };
            init_battle(&mut b, team, ctx, data, rng);
            Some(b)
        }
    }
}

/// `Adventure.ma(b)` + `jn(b)` + `mn(b)` + `qn(b)`.
fn init_battle(
    b: &mut ActiveBattle,
    team: &mut [Mon],
    ctx: &StatContext,
    data: &GameData,
    rng: &mut AwayDice,
) {
    for m in team.iter_mut() {
        m.confused = 0;
    }
    // `jn(u)` HP multiplier
    let gym_m = if b.kind == BattleKind::Gym {
        let len = b.enemies.len().max(1) as f64;
        data.cfg.gym_hp_mult
            * b.gym_power
            * ((data.cfg.team_size as f64) / len)
                .max(1.0)
                .powf(data.cfg.gym_team_exp)
    } else {
        1.0
    };
    let slot_m = if b.slots >= data.cfg.team_size {
        1.0 + data.cfg.enemy_hp_per_ally * ((data.cfg.team_size - 1) as f64)
    } else {
        1.0
    };
    let total_hp_mult = slot_m * gym_m * b.hp_power;
    for e in b.enemies.iter_mut() {
        if e.hp.unwrap_or(1) > 0 {
            e.hp_mult = total_hp_mult;
            e.hp = Some(max_hp(e, ctx, data));
        }
    }
    sync_field(b, team, ctx, data);
    build_queue(b, team, ctx, data, rng);
}

/// Build nodes for a non-league story chapter matching `Adventure.buildChapter(ch)` + `sim.js:stage()`.
fn stage_non_league_chapter(
    sc: &StoryChapterEntry,
    fight: &FightSpec,
    data: &GameData,
    rng: &mut AwayDice,
) -> Vec<StagedNode> {
    let steps = if fight.is_night {
        &sc.steps_night
    } else {
        &sc.steps_day
    };
    let reg_dex_max = data
        .region_by_key
        .get(&sc.reg)
        .and_then(|&ri| data.regions[ri].dex.map(|d| d.1))
        .unwrap_or(151);
    let level_cap = fight.xp_level_cap.unwrap_or(data.cfg.max_level);

    // Track nodes paired with (is_gym, is_chapter_boss, is_trainer_or_static)
    let mut out: Vec<(StagedNode, bool, bool, bool)> = Vec::new();

    for s in steps {
        let weather = match &s.weather {
            Some(Some(w)) => Some(w.clone()),
            Some(None) => None,
            None => None,
        };
        match s.kind.as_str() {
            "route" => {
                // Build local route node list identically to `Adventure.buildChapter` (`dn`)
                // Item placeholders are tracked as `None` so splice indices match JS 1:1.
                let mut dn: Vec<Option<(StagedNode, bool, bool, bool)>> = Vec::new();
                for _ in 0..s.wild {
                    dn.push(Some((
                        StagedNode {
                            kind: NodeKind::StoryWild {
                                ch: sc.ch,
                                dex_max: reg_dex_max,
                                node_dex: s.dex,
                                wild_pool: s.wild_pool.clone(),
                                mythical: sc.mythical,
                                indoor: s.indoor,
                                level_cap,
                            },
                            weather: weather.clone(),
                            is_night: fight.is_night,
                        },
                        false,
                        false,
                        false,
                    )));
                }
                for _ in 0..s.trainers {
                    let lo = dn.len().min(1) as i32;
                    let hi = dn.len() as i32;
                    let pos = rng.rand_int(lo, hi) as usize;
                    let sz = s.tsize.map(|(a, b)| rng.rand_int(a, b).max(1) as usize);
                    let node = StagedNode {
                        kind: NodeKind::StoryTrainerGen {
                            ch: sc.ch,
                            first_chapter: sc.first_chapter,
                            ace: sc.ace,
                            dex_max: reg_dex_max,
                            node_dex: s.dex,
                            class_pools: s.class_pools.clone(),
                            size_fixed: sz,
                            gym_trainer: false,
                            league: false,
                            has_lv: s.has_lv,
                            power: 1.0,
                            rank: 0,
                            stat_mult: 1.0,
                        },
                        weather: weather.clone(),
                        is_night: fight.is_night,
                    };
                    dn.insert(pos.min(dn.len()), Some((node, false, false, true)));
                }
                if s.item && rng.next_f64() < data.xp_cfg.item_event_chance {
                    let pos = rng.rand_int(0, dn.len() as i32) as usize;
                    dn.insert(pos.min(dn.len()), None);
                }
                if s.candy.is_some() {
                    let pos = rng.rand_int(0, dn.len() as i32) as usize;
                    dn.insert(pos.min(dn.len()), None);
                }
                if let Some(p) = s.quest_find_p {
                    if rng.next_f64() < p {
                        let pos = rng.rand_int(0, dn.len() as i32) as usize;
                        dn.insert(pos.min(dn.len()), None);
                    }
                }
                if s.has_phenom {
                    let wild_idxs: Vec<usize> = dn
                        .iter()
                        .enumerate()
                        .filter_map(|(idx, slot)| match slot {
                            Some((n, _, _, _)) if matches!(n.kind, NodeKind::StoryWild { .. }) => {
                                Some(idx)
                            }
                            _ => None,
                        })
                        .collect();
                    if !wild_idxs.is_empty() {
                        let c0 = data.xp_cfg.phenom_chance[0];
                        let c1 = data.xp_cfg.phenom_chance[1];
                        let r1 = rng.next_f64();
                        let r2 = rng.next_f64();
                        if r1 < c0 + r2 * (c1 - c0) {
                            let picked = wild_idxs[rng.pick_idx(wild_idxs.len())];
                            if rng.next_f64() < data.xp_cfg.phenom_item {
                                dn[picked] = None;
                            }
                        }
                    }
                }
                for slot in dn.into_iter().flatten() {
                    out.push(slot);
                }
            }
            "heal" => {
                out.push((
                    StagedNode {
                        kind: NodeKind::Heal,
                        weather: None,
                        is_night: fight.is_night,
                    },
                    false,
                    false,
                    false,
                ));
            }
            "trainer" => {
                if let Some(ref tr) = s.trainer {
                    let pw = tr.power.unwrap_or(if tr.gym_trainer {
                        data.cfg.gym_trainer_damage
                    } else {
                        1.0
                    });
                    out.push((
                        StagedNode {
                            kind: NodeKind::TrainerBattle {
                                team: tr.team.clone(),
                                power: pw,
                                rank: tr.rank,
                                stat_mult: tr.stat_mult,
                                league: tr.league,
                            },
                            weather,
                            is_night: fight.is_night,
                        },
                        false,
                        s.chapter_boss,
                        true,
                    ));
                }
            }
            "static" => {
                if let Some(ch_p) = s.chance {
                    if rng.next_f64() >= ch_p {
                        continue;
                    }
                }
                if let Some((fid, flv, fsh, fpw)) = s.static_foe {
                    out.push((
                        StagedNode {
                            kind: NodeKind::StaticBoss {
                                foe_id: fid,
                                level: flv,
                                shiny: fsh,
                                zone_id: None,
                                elite: 0,
                                chroma: 0,
                                power: fpw.unwrap_or(1.0),
                                hp_power: fpw.unwrap_or(1.0),
                                is_boss: false,
                                is_raid: false,
                                mega_raid_key: None,
                            },
                            weather,
                            is_night: fight.is_night,
                        },
                        false,
                        s.chapter_boss,
                        true,
                    ));
                }
            }
            "gym" => {
                for gt in &s.gym_trainers {
                    out.push((
                        StagedNode {
                            kind: NodeKind::StoryTrainerGen {
                                ch: sc.ch,
                                first_chapter: sc.first_chapter,
                                ace: sc.ace,
                                dex_max: reg_dex_max,
                                node_dex: gt.dex,
                                class_pools: gt.class_pools.clone(),
                                size_fixed: Some(1),
                                gym_trainer: true,
                                league: false,
                                has_lv: gt.has_lv,
                                power: gt.power.unwrap_or(data.cfg.gym_trainer_damage),
                                rank: 0,
                                stat_mult: 1.0,
                            },
                            weather: weather.clone(),
                            is_night: fight.is_night,
                        },
                        false,
                        false,
                        true,
                    ));
                }
                if let Some(ref g) = s.gym {
                    out.push((
                        StagedNode {
                            kind: NodeKind::GymBattle {
                                leader: g.leader.clone(),
                                double: g.double,
                                power: g.power,
                                elite: 0,
                                team: g.team.clone(),
                            },
                            weather,
                            is_night: fight.is_night,
                        },
                        true,
                        false,
                        false,
                    ));
                }
            }
            _ => {}
        }
    }

    if sc.ch == fight.ch && !fight.route_grind {
        let cut = out
            .iter()
            .position(|x| x.1)
            .or_else(|| out.iter().position(|x| x.2))
            .or_else(|| out.iter().rposition(|x| x.3));
        if let Some(to) = cut {
            out.truncate(to + 1);
        }
    }

    out.into_iter().map(|x| x.0).collect()
}

/// Stage nodes for a fight (returns legs; each leg is a list of StagedNodes).
fn stage_fight(
    fight: &FightSpec,
    data: &GameData,
    rng: &mut AwayDice,
) -> Result<(Vec<Vec<StagedNode>>, StatContext), String> {
    let mut ctx = StatContext {
        zone_level_cap: None,
        elite_tier_cap: 0,
        use_hp_boost: true,
        shiny_bonus_by_region: fight.shiny_bonuses.clone(),
        ally_shiny_bonus_override: None,
    };

    match fight.kind.as_str() {
        "zone" | "elite" | "legmega" | "wb" => {
            let zone_id = if fight.kind == "wb" {
                if fight.id > 0 { fight.id } else { 493 }
            } else {
                fight.id
            };
            let z = data
                .legend_zones
                .get(&zone_id)
                .ok_or_else(|| format!("Unknown legend zone {}", zone_id))?;
            let is_elite_boss = fight.kind == "elite" || fight.kind == "legmega";
            let elite_tier = if is_elite_boss {
                if fight.tier == 6 { 5 } else { fight.tier }
            } else {
                0
            };
            let chroma = is_elite_boss && fight.tier == 6;
            let level = if elite_tier > 0 || fight.kind == "wb" {
                data.cfg.max_level
            } else {
                z.level
            };
            let foe_id = if fight.foe > 0 { fight.foe } else { z.id };

            ctx.zone_level_cap = Some(level);
            ctx.elite_tier_cap = elite_tier;
            ctx.use_hp_boost = false; // `T.adv?.zone && !T.adv.zone.mch` => Wt() == 1.0

            let weather = match &z.weather {
                Some(Some(w)) => Some(w.clone()),
                Some(None) => None,
                None => fight.weather.clone(),
            };

            let mut nodes = Vec::new();
            if elite_tier == 0 && fight.kind != "wb" && !z.wild_pool.is_empty() {
                for _ in 0..data.cfg.legend_wild_count {
                    nodes.push(StagedNode {
                        kind: NodeKind::WildWay {
                            zone_id: z.id,
                            dex_max: z.dex_max,
                            lv_min: z.level - data.cfg.legend_wild_lv[0],
                            lv_max: z.level - data.cfg.legend_wild_lv[1],
                        },
                        weather: weather.clone(),
                        is_night: fight.is_night,
                    });
                }
            }

            let knobs = if elite_tier > 0 {
                z.elite_knobs
                    .get(&(foe_id, elite_tier, chroma))
                    .copied()
                    .unwrap_or(crate::data::Knobs { hp: 6.0, power: 1.0 })
            } else {
                z.knobs
                    .get(&foe_id)
                    .copied()
                    .unwrap_or(crate::data::Knobs {
                        hp: data.cfg.legend_hp,
                        power: data.cfg.legend_power,
                    })
            };

            nodes.push(StagedNode {
                kind: NodeKind::StaticBoss {
                    foe_id,
                    level,
                    shiny: chroma,
                    zone_id: Some(z.id),
                    elite: elite_tier,
                    chroma: if chroma { 1 } else { 0 },
                    power: knobs.power,
                    hp_power: knobs.hp,
                    is_boss: true,
                    is_raid: false,
                    mega_raid_key: None,
                },
                weather,
                is_night: fight.is_night,
            });
            Ok((vec![nodes], ctx))
        }
        "mega" => {
            let mch_key = fight
                .mch
                .clone()
                .or_else(|| data.mega_chapters_by_zone.get(&fight.id).cloned())
                .ok_or_else(|| format!("Unknown mega chapter for fight {}", fight.key))?;
            let mc = data
                .mega_chapters
                .get(&mch_key)
                .ok_or_else(|| format!("Unknown mega chapter {}", mch_key))?;
            ctx.zone_level_cap = Some(mc.foe_level);
            ctx.use_hp_boost = true; // `adv.zone.mch` is truthy => Wt() == HP_BOOST!
            let weather = fight.weather.clone().or_else(|| mc.when.clone());
            let node = StagedNode {
                kind: NodeKind::StaticBoss {
                    foe_id: mc.foe_id,
                    level: mc.foe_level,
                    shiny: fight.shiny.unwrap_or(mc.foe_shiny),
                    zone_id: None,
                    elite: 0,
                    chroma: 0,
                    power: mc.knobs.power,
                    hp_power: mc.knobs.hp,
                    is_boss: true,
                    is_raid: false,
                    mega_raid_key: Some(mc.key.clone()),
                },
                weather,
                is_night: fight.is_night,
            };
            Ok((vec![vec![node]], ctx))
        }
        "league" => {
            let reg_idx = *data
                .region_by_key
                .get(&fight.reg)
                .ok_or_else(|| format!("Unknown region {}", fight.reg))?;
            let region = &data.regions[reg_idx];
            ctx.elite_tier_cap = fight.tier;
            ctx.use_hp_boost = true;
            let tier_mult = data
                .cfg
                .elite_league_power
                .get(&fight.tier)
                .copied()
                .unwrap_or(1.0);
            let mut nodes = Vec::new();
            for &ch in &region.league_chapters {
                if let Some(lc) = data.league_chapters.get(&ch) {
                    let g = if fight.is_night {
                        lc.gym_night.as_ref().or(lc.gym_day.as_ref())
                    } else {
                        lc.gym_day.as_ref()
                    };
                    let Some(g) = g else { continue };
                    if lc.has_heal {
                        nodes.push(StagedNode {
                            kind: NodeKind::Heal,
                            weather: None,
                            is_night: fight.is_night,
                        });
                    }
                    nodes.push(StagedNode {
                        kind: NodeKind::GymBattle {
                            leader: g.leader.clone(),
                            double: g.double,
                            power: g.power * tier_mult,
                            elite: fight.tier,
                            team: g
                                .team
                                .iter()
                                .map(|&(id, _)| (id, data.cfg.max_level))
                                .collect(),
                        },
                        weather: None,
                        is_night: fight.is_night,
                    });
                }
            }
            Ok((vec![nodes], ctx))
        }
        "gym" => {
            ctx.use_hp_boost = true;
            let mut legs = Vec::new();
            let from = if fight.from > 0 { fight.from } else { fight.ch };
            let mut league_ra_consumed = false;
            for ch in from..=fight.ch {
                if let Some(lc) = data.league_chapters.get(&ch) {
                    if !league_ra_consumed {
                        league_ra_consumed = true;
                        if let Some(&ridx) = data.region_by_key.get(&fight.reg) {
                            let n_calls = data.regions[ridx].league_chapters.len() * 4;
                            for _ in 0..n_calls {
                                let _ = rng.next_f64();
                            }
                        }
                    }
                    let src = if fight.is_night {
                        &lc.story_nodes_night
                    } else {
                        &lc.story_nodes_day
                    };
                    let mut nodes = Vec::new();
                    for n in src {
                        let weather = match &n.weather {
                            Some(Some(w)) => Some(w.clone()),
                            Some(None) => None,
                            None => None,
                        };
                        match n.kind.as_str() {
                            "heal" => nodes.push(StagedNode {
                                kind: NodeKind::Heal,
                                weather: None,
                                is_night: fight.is_night,
                            }),
                            "gym" => {
                                if let Some(ref g) = n.gym {
                                    nodes.push(StagedNode {
                                        kind: NodeKind::GymBattle {
                                            leader: g.leader.clone(),
                                            double: g.double,
                                            power: g.power,
                                            elite: 0,
                                            team: g.team.clone(),
                                        },
                                        weather,
                                        is_night: fight.is_night,
                                    });
                                }
                            }
                            "trainer" => {
                                if let Some(ref tr) = n.trainer {
                                    let pw = tr.power.unwrap_or(if tr.gym_trainer {
                                        data.cfg.gym_trainer_damage
                                    } else {
                                        1.0
                                    });
                                    nodes.push(StagedNode {
                                        kind: NodeKind::TrainerBattle {
                                            team: tr.team.clone(),
                                            power: pw,
                                            rank: tr.rank,
                                            stat_mult: tr.stat_mult,
                                            league: tr.league,
                                        },
                                        weather,
                                        is_night: fight.is_night,
                                    });
                                }
                            }
                            "static" => {
                                if let Some((fid, flv, fsh, fpw)) = n.static_foe {
                                    nodes.push(StagedNode {
                                        kind: NodeKind::StaticBoss {
                                            foe_id: fid,
                                            level: flv,
                                            shiny: fsh,
                                            zone_id: None,
                                            elite: 0,
                                            chroma: 0,
                                            power: fpw.unwrap_or(1.0),
                                            hp_power: fpw.unwrap_or(1.0),
                                            is_boss: false,
                                            is_raid: false,
                                            mega_raid_key: None,
                                        },
                                        weather,
                                        is_night: fight.is_night,
                                    });
                                }
                            }
                            _ => {}
                        }
                        if ch == fight.ch && !fight.route_grind && (n.kind == "gym" || n.chapter_boss) {
                            break;
                        }
                    }
                    legs.push(nodes);
                } else if let Some(sc) = data.story_chapters.get(&ch) {
                    legs.push(stage_non_league_chapter(sc, fight, data, rng));
                } else {
                    return Err(format!("Missing chapter {}", ch));
                }
            }
            Ok((legs, ctx))
        }
        "raid" => {
            let boss_id = fight
                .raid_boss
                .unwrap_or(if fight.foe > 0 { fight.foe } else { fight.id });
            let p = data
                .poke(boss_id)
                .ok_or_else(|| format!("Unknown raid boss {}", boss_id))?;
            let adj = data.cfg.raid_boss_adj.get(&boss_id).copied().unwrap_or(1.0);
            let bst_ratio = data.cfg.raid_boss_bst_ref / (p.bst as f64);
            let hp_power = data.cfg.raid_boss_hp * bst_ratio.powf(data.cfg.raid_boss_hp_exp) * adj;
            let power =
                data.cfg.raid_boss_power * bst_ratio.powf(data.cfg.raid_boss_power_exp) * adj;
            let primary_type_name = data
                .type_names
                .get(p.types[0] as usize)
                .map(|s| s.as_str())
                .unwrap_or("normal");
            let weather = fight.weather.clone().or_else(|| {
                data.raid_places
                    .get(primary_type_name)
                    .cloned()
                    .flatten()
            });
            ctx.use_hp_boost = true;
            let node = StagedNode {
                kind: NodeKind::StaticBoss {
                    foe_id: boss_id,
                    level: data.cfg.raid_level,
                    shiny: fight.shiny.unwrap_or(true),
                    zone_id: None,
                    elite: 0,
                    chroma: 0,
                    power,
                    hp_power,
                    is_boss: true,
                    is_raid: true,
                    mega_raid_key: None,
                },
                weather,
                is_night: fight.is_night,
            };
            Ok((vec![vec![node]], ctx))
        }
        other => Err(format!("Unsupported fight kind in battle engine: {}", other)),
    }
}

/// Run a single seeded XP trial (matching `train.js:measureXpAttempt`).
pub fn run_xp_trial(
    fight: &FightSpec,
    team_inputs: &[MonInput],
    seed: i32,
    data: &GameData,
    with_trace: bool,
) -> TrialResult {
    let mut f = fight.clone();
    f.track_xp = true;
    run_trial(&f, team_inputs, seed, data, with_trace)
}

/// Run a single seeded trial matching `sim.js:trialInSandbox`.
pub fn run_trial(
    fight: &FightSpec,
    team_inputs: &[MonInput],
    seed: i32,
    data: &GameData,
    with_trace: bool,
) -> TrialResult {
    if team_inputs.is_empty() {
        return TrialResult {
            seed,
            win: false,
            prog: 0.0,
            steps: 0,
            xp: if fight.track_xp { Some(0) } else { None },
            error: Some("队伍为空".to_string()),
            trace: Vec::new(),
        };
    }

    let trainer_key = fight.trainer_key.as_deref().unwrap_or(":");
    let casino_ok = fight.casino_ok.unwrap_or(false);
    let seed_key = format!("pcwr|{}|{}", fight.key, seed);
    let mut rng = AwayDice::new(trainer_key, &seed_key, data.fo);
    let mut trace = Vec::new();

    let (legs, ctx) = match stage_fight(fight, data, &mut rng) {
        Ok(v) => v,
        Err(e) => {
            return TrialResult {
                seed,
                win: false,
                prog: 0.0,
                steps: 0,
                xp: if fight.track_xp { Some(0) } else { None },
                error: Some(e),
                trace: Vec::new(),
            };
        }
    };

    // Build team (for elite bosses & elite leagues, apply Game.eliteTeam: oneSpecies + teamApart + oneLegend)
    let mut team: Vec<Mon> = team_inputs.iter().map(|m| m.to_mon(data)).collect();
    if ctx.elite_tier_cap > 0 {
        let mut seen_species = std::collections::HashSet::new();
        let mut kept: Vec<Mon> = Vec::with_capacity(team.len());
        let mut legends = 0usize;
        for m in team {
            let sp = data.poke(m.id).map(|p| p.species_id).unwrap_or(m.id);
            if seen_species.contains(&sp) {
                continue;
            }
            if kept.iter().any(|k| data.team_apart(m.id, k.id)) {
                continue;
            }
            let is_leg = data.poke(m.id).map(|p| p.is_legend).unwrap_or(false);
            if is_leg && legends >= data.cfg.elite_legends {
                continue;
            }
            if is_leg {
                legends += 1;
            }
            seen_species.insert(sp);
            kept.push(m);
        }
        team = kept;
    }
    if fight.kind == "raid" {
        for ally in &fight.raid_allies {
            let mut m = ally.to_mon(data);
            m.mine = false;
            team.push(m);
        }
    }

    let level_cap = fight.xp_level_cap.unwrap_or(data.cfg.max_level);
    let xp_enabled = fight.track_xp
        || (fight.kind == "gym" && team.iter().any(|m| m.mine && m.level < level_cap));
    let mut xp_tracker = XpTracker {
        enabled: xp_enabled,
        fight_reg: if fight.reg.is_empty() {
            "kanto".to_string()
        } else {
            fight.reg.clone()
        },
        xp_region: fight.xp_region.clone().unwrap_or_else(|| {
            if fight.reg.is_empty() {
                "kanto".to_string()
            } else {
                fight.reg.clone()
            }
        }),
        level_cap,
        xp_buff_mult: fight.xp_buff_mult.unwrap_or(1.0),
        buddy_uid: fight.buddy_uid.clone(),
        buddy_ko: fight.buddy_ko,
        wild_count: fight.wild_count,
        trainer_key: trainer_key.to_string(),
        initial: team.iter().map(|m| (m.level, m.xp)).collect(),
    };

    let mut steps = 0i32;
    let num_legs = legs.len();

    for (leg_idx, nodes) in legs.iter().enumerate() {
        let last_leg = leg_idx == num_legs - 1;
        let to = nodes.len().saturating_sub(1);
        let mut node_idx = 0usize;

        // `G.healTeam()` at start of each leg
        for m in team.iter_mut() {
            m.hp = Some(max_hp(m, &ctx, data));
            m.status = StatusKind::None;
            m.sleep = 0;
            m.confused = 0;
            m.bit = 0;
            m.lost = 0;
            m.st_cap = None;
            m.miss_pity = false;
        }

        let mut battle: Option<ActiveBattle> = None;

        for iter in 0..20000 {
            if !last_leg && node_idx > to {
                break;
            }
            let at = node_idx;
            steps += 1;

            if battle.is_none() {
                if !team.iter().any(|m| cur_hp(m, &ctx, data) > 0) {
                    for m in team.iter_mut() {
                        m.hp = Some(max_hp(m, &ctx, data));
                    }
                }
                if node_idx >= nodes.len() {
                    return TrialResult {
                        seed,
                        win: true,
                        prog: 1.0,
                        steps,
                        xp: total_xp_gained(&team, &xp_tracker, data),
                        error: None,
                        trace,
                    };
                }
                match start_node_battle(
                    &nodes[node_idx],
                    &mut team,
                    &fight.reg,
                    &ctx,
                    data,
                    &mut rng,
                    &mut xp_tracker,
                )
                {
                    None => {
                        // Heal node: advances immediately
                        node_idx += 1;
                        if with_trace {
                            trace.push(format!("step={} node={} heal rng={}", steps, at, rng.calls));
                        }
                        if fight.route_grind && last_leg && at == to {
                            return TrialResult {
                                seed,
                                win: true,
                                prog: 1.0,
                                steps,
                                xp: total_xp_gained(&team, &xp_tracker, data),
                                error: None,
                                trace,
                            };
                        }
                        continue;
                    }
                    Some(b) => {
                        if with_trace {
                            let ehp: Vec<i32> = b.enemies.iter().map(|e| e.hp.unwrap_or(0)).collect();
                            trace.push(format!(
                                "step={} node={} battleStart foes={:?} rng={}",
                                steps, at, ehp, rng.calls
                            ));
                        }
                        // Matches `sim.js:trialInSandbox`: `last && at === to && f.routeGrind && !has('defeat')`
                        if fight.route_grind && last_leg && at == to {
                            return TrialResult {
                                seed,
                                win: true,
                                prog: 1.0,
                                steps,
                                xp: total_xp_gained(&team, &xp_tracker, data),
                                error: None,
                                trace,
                            };
                        }
                        battle = Some(b);
                        continue;
                    }
                }
            }

            // Active battle step (`co()` lines 1295-1325)
            let b = battle.as_mut().unwrap();
            let (sent_uid, _any_change) = sync_field(b, &mut team, &ctx, data);
            if sent_uid {
                if with_trace {
                    trace.push(format!("step={} send allies={:?} foes={:?}", steps, b.allies, b.foes));
                }
                continue;
            }

            if b.queue.is_empty() {
                b.turn += 1;
                for e in b.enemies.iter_mut() {
                    if e.lock_cd > 0 {
                        e.lock_cd -= 1;
                    }
                }
                b.calm += 1;
                if b.calm > data.cfg.stall_rounds || b.turn > data.cfg.max_rounds {
                    let ally_ratio = team.iter().map(|m| cur_hp(m, &ctx, data) as f64).sum::<f64>()
                        / team.iter().map(|m| max_hp(m, &ctx, data) as f64).sum::<f64>().max(1.0);
                    let foe_ratio = b.enemies.iter().map(|e| cur_hp(e, &ctx, data) as f64).sum::<f64>()
                        / b.enemies.iter().map(|e| max_hp(e, &ctx, data) as f64).sum::<f64>().max(1.0);
                    if ally_ratio > foe_ratio && b.elite == 0 {
                        for e in b.enemies.iter_mut() {
                            e.hp = Some(0);
                        }
                        if last_leg && at == to {
                            return TrialResult {
                                seed,
                                win: true,
                                prog: 1.0,
                                steps,
                                xp: total_xp_gained(&team, &xp_tracker, data),
                                error: None,
                                trace,
                            };
                        }
                        post_victory_rng(b, &mut rng, casino_ok);
                        battle = None;
                        node_idx += 1;
                        continue;
                    } else {
                        let prog = calc_loss_prog(leg_idx, num_legs, at, to, b, &ctx, data);
                        return TrialResult {
                            seed,
                            win: false,
                            prog,
                            steps,
                            xp: total_xp_gained(&team, &xp_tracker, data),
                            error: None,
                            trace,
                        };
                    }
                }
                build_queue(b, &team, &ctx, data, &mut rng);
            }

            // Pop valid actor (JS recurses `to()` on stale queue entries without incrementing external `steps`!)
            let mut actor_opt = None;
            while let Some(entry) = b.queue.first().cloned() {
                b.queue.remove(0);
                if entry.ally {
                    let alive = team
                        .iter()
                        .position(|m| m.uid == entry.uid && cur_hp(m, &ctx, data) > 0);
                    if let Some(ai) = alive {
                        if b.allies.contains(&entry.uid) && !b.active_foe_indices().is_empty() {
                            actor_opt = Some((true, ai));
                            break;
                        }
                    }
                } else {
                    let alive = b
                        .enemies
                        .iter()
                        .position(|e| e.uid == entry.uid && e.hp.unwrap_or(1) > 0);
                    if let Some(ei) = alive {
                        let has_ally = b
                            .allies
                            .iter()
                            .any(|u| team.iter().any(|m| m.uid == *u && cur_hp(m, &ctx, data) > 0));
                        if b.foes.contains(&entry.uid) && has_ally {
                            actor_opt = Some((false, ei));
                            break;
                        }
                    }
                }
            }

            let Some((is_ally, actor_idx)) = actor_opt else {
                // Queue drained with no valid actors: next iteration refills queue (matches `return to()`)
                steps -= 1;
                let _ = iter;
                continue;
            };

            let mut damaged_boss_uid: Option<String> = None;

            if is_ally {
                let skip = pre_action_status(b, &mut team[actor_idx], true, &ctx, data, &mut rng);
                if !skip {
                    let foe_idxs = b.active_foe_indices();
                    let target_fi = pick_ally_target(
                        &team[actor_idx],
                        &foe_idxs,
                        &b.enemies,
                        b.weather.as_deref(),
                        b.is_night,
                        &ctx,
                        data,
                        &mut rng,
                    );
                    let mut def_copy = b.enemies[target_fi].clone();
                    let (dmg, mv_idx) = execute_single_attack(
                        b,
                        &mut team[actor_idx],
                        &mut def_copy,
                        true,
                        &ctx,
                        data,
                        &mut rng,
                    );
                    b.enemies[target_fi] = def_copy;
                    if dmg > 0 {
                        damaged_boss_uid = Some(b.enemies[target_fi].uid.clone());
                    }
                    if b.enemies[target_fi].hp.unwrap_or(1) <= 0 {
                        award_ko_xp(b, &mut team, &mut xp_tracker, &ctx, data);
                    }
                    if with_trace {
                        let mv = &data.moves[mv_idx as usize];
                        let ast = stats_of(&team[actor_idx], false, &ctx, data);
                        let dst = stats_of(&b.enemies[target_fi], false, &ctx, data);
                        trace.push(format!(
                            "step={} T{} ally={} mv={}(pw={}) atk={} spa={} def={} spd={} dmg={} foe_hp={} xp={:?} rng={}",
                            steps,
                            b.turn,
                            team[actor_idx].id,
                            mv.key,
                            move_power(mv, data),
                            ast.atk,
                            ast.spa,
                            dst.def,
                            dst.spd,
                            dmg,
                            b.enemies[target_fi].hp.unwrap_or(0),
                            total_xp_gained(&team, &xp_tracker, data),
                            rng.calls
                        ));
                    }
                }
                // Check if all enemies KO'd by attack
                if b.alive_enemies_indices().is_empty() {
                    if last_leg && at == to {
                        return TrialResult {
                            seed,
                            win: true,
                            prog: 1.0,
                            steps,
                            xp: total_xp_gained(&team, &xp_tracker, data),
                            error: None,
                            trace,
                        };
                    }
                    post_victory_rng(b, &mut rng, casino_ok);
                    battle = None;
                    node_idx += 1;
                    continue;
                }
                // Check if ally KO'd by confusion self-hit
                if !team.iter().any(|m| cur_hp(m, &ctx, data) > 0) {
                    let prog = calc_loss_prog(leg_idx, num_legs, at, to, b, &ctx, data);
                    return TrialResult {
                        seed,
                        win: false,
                        prog,
                        steps,
                        xp: total_xp_gained(&team, &xp_tracker, data),
                        error: None,
                        trace,
                    };
                }
                // Post-action DOT on ally (`Xn`)
                if cur_hp(&team[actor_idx], &ctx, data) > 0 {
                    post_action_status(b, &mut team[actor_idx], true, &ctx, data);
                    if !team.iter().any(|m| cur_hp(m, &ctx, data) > 0) {
                        let prog = calc_loss_prog(leg_idx, num_legs, at, to, b, &ctx, data);
                        return TrialResult {
                            seed,
                            win: false,
                            prog,
                            steps,
                            xp: total_xp_gained(&team, &xp_tracker, data),
                            error: None,
                            trace,
                        };
                    }
                }
                // Boss rage & riposte (`qo`)
                if !skip && (b.zone_id.is_some() || b.is_boss) {
                    if let Some(ref fuid) = damaged_boss_uid {
                        execute_boss_riposte(b, &mut team, fuid, &ctx, data, &mut rng);
                        if !team.iter().any(|m| cur_hp(m, &ctx, data) > 0) {
                            let prog = calc_loss_prog(leg_idx, num_legs, at, to, b, &ctx, data);
                            return TrialResult {
                                seed,
                                win: false,
                                prog,
                                steps,
                                xp: total_xp_gained(&team, &xp_tracker, data),
                                error: None,
                                trace,
                            };
                        }
                    }
                }
            } else {
                // Enemy turn
                let mut enemy_copy = b.enemies[actor_idx].clone();
                let skip = pre_action_status(b, &mut enemy_copy, false, &ctx, data, &mut rng);
                b.enemies[actor_idx] = enemy_copy;
                if b.enemies[actor_idx].hp.unwrap_or(1) <= 0 {
                    award_ko_xp(b, &mut team, &mut xp_tracker, &ctx, data);
                }

                if !skip {
                    let alive_ally_idxs: Vec<usize> = b
                        .allies
                        .iter()
                        .filter_map(|uid| {
                            team.iter()
                                .position(|m| m.uid == *uid && cur_hp(m, &ctx, data) > 0)
                        })
                        .collect();
                    if !alive_ally_idxs.is_empty() {
                        let use_aoe = b.zone_id.is_none()
                            && !b.is_boss
                            && data.cfg.boss_zone_total > 0.0
                            && b.slots >= data.cfg.team_size
                            && alive_ally_idxs.len() > 1;
                        if use_aoe {
                            // `Fo(b, enemy, Ga)`
                            let first_st = pick_status_move(&b.enemies[actor_idx], &team[alive_ally_idxs[0]], data);
                            if first_st.is_some() && rng.next_f64() < data.cfg.status_move_chance {
                                let ti = alive_ally_idxs[rng.pick_idx(alive_ally_idxs.len())];
                                let mut ec = b.enemies[actor_idx].clone();
                                execute_single_attack(b, &mut ec, &mut team[ti], false, &ctx, data, &mut rng);
                                b.enemies[actor_idx] = ec;
                            } else {
                                let refs: Vec<&Mon> = alive_ally_idxs.iter().map(|&i| &team[i]).collect();
                                let mv = choose_move(&b.enemies[actor_idx], &refs, b.weather.as_deref(), b.is_night, &ctx, data);
                                if mv.power <= 0.0 {
                                    let ti = alive_ally_idxs[rng.pick_idx(alive_ally_idxs.len())];
                                    let mut ec = b.enemies[actor_idx].clone();
                                    execute_single_attack(b, &mut ec, &mut team[ti], false, &ctx, data, &mut rng);
                                    b.enemies[actor_idx] = ec;
                                } else {
                                    let mult = b.enemy_damage_mult(data) * data.cfg.boss_zone_total / (alive_ally_idxs.len() as f64);
                                    for &ai in &alive_ally_idxs {
                                        let mut hit = roll_attack(
                                            &b.enemies[actor_idx],
                                            &team[ai],
                                            Some(mv),
                                            None,
                                            b.weather.as_deref(),
                                            b.is_night,
                                            &ctx,
                                            data,
                                            &mut rng,
                                        );
                                        if hit.damage > 0 {
                                            scale_hit(&mut hit, mult);
                                            b.calm = 0;
                                        }
                                        cap_multihit(&mut hit, &team[ai], &ctx, data);
                                        let before = cur_hp(&team[ai], &ctx, data);
                                        team[ai].hp = Some((before - hit.damage).max(0));
                                        let mut ec = b.enemies[actor_idx].clone();
                                        apply_drain(&mut ec, &hit, before, &ctx, data);
                                        b.enemies[actor_idx] = ec;
                                        if hit.damage > 0 && cur_hp(&team[ai], &ctx, data) > 0 {
                                            apply_secondary_status(b, &mut team[ai], hit.move_used, data, &mut rng);
                                        }
                                    }
                                }
                            }
                        } else {
                            let ti = alive_ally_idxs[rng.pick_idx(alive_ally_idxs.len())];
                            let mut ec = b.enemies[actor_idx].clone();
                            let (dmg, mv_idx) = execute_single_attack(
                                b,
                                &mut ec,
                                &mut team[ti],
                                false,
                                &ctx,
                                data,
                                &mut rng,
                            );
                            b.enemies[actor_idx] = ec;
                            if with_trace {
                                trace.push(format!(
                                    "step={} T{} foe={} mv={} dmg={} ally={} hp={} rng={}",
                                    steps,
                                    b.turn,
                                    b.enemies[actor_idx].id,
                                    data.moves[mv_idx as usize].key,
                                    dmg,
                                    team[ti].id,
                                    team[ti].hp.unwrap_or(0),
                                    rng.calls
                                ));
                            }
                        }
                    }
                }

                // Check if all allies KO'd
                if !team.iter().any(|m| cur_hp(m, &ctx, data) > 0) {
                    let prog = calc_loss_prog(leg_idx, num_legs, at, to, b, &ctx, data);
                    return TrialResult {
                        seed,
                        win: false,
                        prog,
                        steps,
                        xp: total_xp_gained(&team, &xp_tracker, data),
                        error: None,
                        trace,
                    };
                }
                // Check if enemy KO'd by confusion self-hit
                if b.alive_enemies_indices().is_empty() {
                    if last_leg && at == to {
                        return TrialResult {
                            seed,
                            win: true,
                            prog: 1.0,
                            steps,
                            xp: total_xp_gained(&team, &xp_tracker, data),
                            error: None,
                            trace,
                        };
                    }
                    post_victory_rng(b, &mut rng, casino_ok);
                    battle = None;
                    node_idx += 1;
                    continue;
                }
                // Post-action DOT on enemy (`Xn`)
                if b.enemies[actor_idx].hp.unwrap_or(0) > 0 {
                    let mut ec = b.enemies[actor_idx].clone();
                    post_action_status(b, &mut ec, false, &ctx, data);
                    b.enemies[actor_idx] = ec;
                    if b.enemies[actor_idx].hp.unwrap_or(1) <= 0 {
                        award_ko_xp(b, &mut team, &mut xp_tracker, &ctx, data);
                    }
                    if b.alive_enemies_indices().is_empty() {
                        if last_leg && at == to {
                            return TrialResult {
                                seed,
                                win: true,
                                prog: 1.0,
                                steps,
                                xp: total_xp_gained(&team, &xp_tracker, data),
                                error: None,
                                trace,
                            };
                        }
                        post_victory_rng(b, &mut rng, casino_ok);
                        battle = None;
                        node_idx += 1;
                        continue;
                    }
                }
            }
        }
    }

    TrialResult {
        seed,
        win: false,
        prog: 0.0,
        steps,
        xp: total_xp_gained(&team, &xp_tracker, data),
        error: Some("步数超限".to_string()),
        trace,
    }
}

fn calc_loss_prog(
    leg_idx: usize,
    num_legs: usize,
    at: usize,
    to: usize,
    b: &ActiveBattle,
    ctx: &StatContext,
    data: &GameData,
) -> f64 {
    let all_hp: f64 = b.enemies.iter().map(|e| max_hp(e, ctx, data) as f64).sum();
    let left_hp: f64 = b
        .enemies
        .iter()
        .map(|e| (e.hp.unwrap_or(0).max(0)) as f64)
        .sum();
    let node_frac = if all_hp > 0.0 {
        1.0 - left_hp / all_hp
    } else {
        0.0
    };
    let p = ((leg_idx as f64) + ((at as f64) + node_frac) / ((to + 1) as f64)) / (num_legs as f64);
    p.clamp(0.0, 1.0)
}

/// Outcome of fighting a single CandyRun/Tower trainer floor (team HP & status persist!).
pub(crate) struct TowerFloorOutcome {
    pub won: bool,
    pub prog: f64,
    pub steps: i32,
    pub err: bool,
}

/// Fight one CandyRun / Underground trainer floor reusing `Adventure.step` battle primitives.
/// Team HP and status carry over between floors.
/// When `casino_ok`, trainer victories burn 1 RNG matching game `_t()&&la()<COINS.trainerChance`.
pub(crate) fn run_tower_trainer_node(
    foe_team: Vec<(i32, i32, u8)>,
    rank: u8,
    stat_mult: f64,
    reg: &str,
    team: &mut [Mon],
    ctx: &StatContext,
    data: &GameData,
    rng: &mut AwayDice,
    step_budget: i32,
    casino_ok: bool,
) -> TowerFloorOutcome {
    let node = StagedNode {
        kind: NodeKind::TrainerBattle {
            team: foe_team,
            power: 1.0,
            rank,
            stat_mult,
            league: false,
        },
        weather: None,
        is_night: false,
    };

    let mut dummy_xp = XpTracker {
        enabled: false,
        fight_reg: reg.to_string(),
        xp_region: reg.to_string(),
        level_cap: data.cfg.max_level,
        xp_buff_mult: 1.0,
        buddy_uid: None,
        buddy_ko: 0,
        wild_count: 0,
        trainer_key: ":".to_string(),
        initial: Vec::new(),
    };
    let mut steps = 0i32;
    let mut battle = match start_node_battle(&node, team, reg, ctx, data, rng, &mut dummy_xp) {
        Some(b) => {
            steps += 1; // battle start step
            b
        }
        None => {
            return TowerFloorOutcome {
                won: true,
                prog: 1.0,
                steps: 1,
                err: false,
            };
        }
    };

    while steps < step_budget {
        steps += 1;
        let (sent_uid, _) = sync_field(&mut battle, team, ctx, data);
        if sent_uid {
            continue;
        }

        if battle.queue.is_empty() {
            battle.turn += 1;
            for e in battle.enemies.iter_mut() {
                if e.lock_cd > 0 {
                    e.lock_cd -= 1;
                }
            }
            battle.calm += 1;
            if battle.calm > data.cfg.stall_rounds || battle.turn > data.cfg.max_rounds {
                let ally_ratio = team.iter().map(|m| cur_hp(m, ctx, data) as f64).sum::<f64>()
                    / team.iter().map(|m| max_hp(m, ctx, data) as f64).sum::<f64>().max(1.0);
                let foe_ratio = battle.enemies.iter().map(|e| cur_hp(e, ctx, data) as f64).sum::<f64>()
                    / battle.enemies.iter().map(|e| max_hp(e, ctx, data) as f64).sum::<f64>().max(1.0);
                if ally_ratio > foe_ratio {
                    post_victory_rng(&battle, rng, casino_ok);
                    return TowerFloorOutcome {
                        won: true,
                        prog: 1.0,
                        steps,
                        err: false,
                    };
                } else {
                    let prog = calc_loss_prog(0, 1, 0, 0, &battle, ctx, data);
                    return TowerFloorOutcome {
                        won: false,
                        prog,
                        steps,
                        err: false,
                    };
                }
            }
            build_queue(&mut battle, team, ctx, data, rng);
        }

        let mut actor_opt = None;
        while let Some(entry) = battle.queue.first().cloned() {
            battle.queue.remove(0);
            if entry.ally {
                let alive = team
                    .iter()
                    .position(|m| m.uid == entry.uid && cur_hp(m, ctx, data) > 0);
                if let Some(ai) = alive {
                    if battle.allies.contains(&entry.uid) && !battle.active_foe_indices().is_empty() {
                        actor_opt = Some((true, ai));
                        break;
                    }
                }
            } else {
                let alive = battle
                    .enemies
                    .iter()
                    .position(|e| e.uid == entry.uid && e.hp.unwrap_or(1) > 0);
                if let Some(ei) = alive {
                    let has_ally = battle
                        .allies
                        .iter()
                        .any(|u| team.iter().any(|m| m.uid == *u && cur_hp(m, ctx, data) > 0));
                    if battle.foes.contains(&entry.uid) && has_ally {
                        actor_opt = Some((false, ei));
                        break;
                    }
                }
            }
        }

        let Some((is_ally, actor_idx)) = actor_opt else {
            steps -= 1;
            continue;
        };

        if is_ally {
            let skip = pre_action_status(&mut battle, &mut team[actor_idx], true, ctx, data, rng);
            if !skip {
                let foe_idxs = battle.active_foe_indices();
                let target_fi = pick_ally_target(
                    &team[actor_idx],
                    &foe_idxs,
                    &battle.enemies,
                    battle.weather.as_deref(),
                    battle.is_night,
                    ctx,
                    data,
                    rng,
                );
                let mut def_copy = battle.enemies[target_fi].clone();
                let _ = execute_single_attack(
                    &mut battle,
                    &mut team[actor_idx],
                    &mut def_copy,
                    true,
                    ctx,
                    data,
                    rng,
                );
                battle.enemies[target_fi] = def_copy;
            }
            if battle.alive_enemies_indices().is_empty() {
                post_victory_rng(&battle, rng, casino_ok);
                return TowerFloorOutcome {
                    won: true,
                    prog: 1.0,
                    steps,
                    err: false,
                };
            }
            if !team.iter().any(|m| cur_hp(m, ctx, data) > 0) {
                let prog = calc_loss_prog(0, 1, 0, 0, &battle, ctx, data);
                return TowerFloorOutcome {
                    won: false,
                    prog,
                    steps,
                    err: false,
                };
            }
            if cur_hp(&team[actor_idx], ctx, data) > 0 {
                post_action_status(&mut battle, &mut team[actor_idx], true, ctx, data);
                if !team.iter().any(|m| cur_hp(m, ctx, data) > 0) {
                    let prog = calc_loss_prog(0, 1, 0, 0, &battle, ctx, data);
                    return TowerFloorOutcome {
                        won: false,
                        prog,
                        steps,
                        err: false,
                    };
                }
            }
        } else {
            let mut enemy_copy = battle.enemies[actor_idx].clone();
            let skip = pre_action_status(&mut battle, &mut enemy_copy, false, ctx, data, rng);
            battle.enemies[actor_idx] = enemy_copy;

            if !skip {
                let alive_ally_idxs: Vec<usize> = battle
                    .allies
                    .iter()
                    .filter_map(|uid| {
                        team.iter()
                            .position(|m| m.uid == *uid && cur_hp(m, ctx, data) > 0)
                    })
                    .collect();
                if !alive_ally_idxs.is_empty() {
                    let ti = alive_ally_idxs[rng.pick_idx(alive_ally_idxs.len())];
                    let mut ec = battle.enemies[actor_idx].clone();
                    let _ = execute_single_attack(
                        &mut battle,
                        &mut ec,
                        &mut team[ti],
                        false,
                        ctx,
                        data,
                        rng,
                    );
                    battle.enemies[actor_idx] = ec;
                }
            }
            if !team.iter().any(|m| cur_hp(m, ctx, data) > 0) {
                let prog = calc_loss_prog(0, 1, 0, 0, &battle, ctx, data);
                return TowerFloorOutcome {
                    won: false,
                    prog,
                    steps,
                    err: false,
                };
            }
            if battle.alive_enemies_indices().is_empty() {
                post_victory_rng(&battle, rng, casino_ok);
                return TowerFloorOutcome {
                    won: true,
                    prog: 1.0,
                    steps,
                    err: false,
                };
            }
            if battle.enemies[actor_idx].hp.unwrap_or(0) > 0 {
                let mut ec = battle.enemies[actor_idx].clone();
                post_action_status(&mut battle, &mut ec, false, ctx, data);
                battle.enemies[actor_idx] = ec;
                if battle.alive_enemies_indices().is_empty() {
                    post_victory_rng(&battle, rng, casino_ok);
                    return TowerFloorOutcome {
                        won: true,
                        prog: 1.0,
                        steps,
                        err: false,
                    };
                }
            }
        }
    }

    TowerFloorOutcome {
        won: false,
        prog: 0.0,
        steps,
        err: true,
    }
}
