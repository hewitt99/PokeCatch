//! Exact port of Poke'Catch `Game` stat / move / taste / rank / shiny / counterParts formulas.

use crate::data::{GameData, MoveCat, MoveEntry, PokemonEntry, StatusKind};
use crate::rng::AwayDice;
use serde::{Deserialize, Serialize};

pub const DITTO_ID: i32 = 132;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct TasteSpec {
    /// Disliked stat ("atk"|"def"|"spa"|"spd"|"spe")
    pub h: String,
    /// Map of raised stat -> strength (0..25)
    #[serde(default)]
    pub up: std::collections::HashMap<String, f64>,
}

impl TasteSpec {
    /// Exact port of `TASTES.eff(q)` and `TASTES.mult(taste, stat)`.
    pub fn mult(&self, stat: &str, data: &GameData) -> f64 {
        let valid = matches!(stat, "atk" | "def" | "spa" | "spd" | "spe");
        if !valid {
            return 1.0;
        }
        let q = self.up.get(stat).copied().unwrap_or(0.0);
        let r = q.clamp(0.0, data.cfg.taste_max) / data.cfg.taste_max;
        let eff = data.cfg.taste_cap * ((1.0 - data.cfg.taste_lin) * (1.0 - (1.0 - r).powi(2)) + data.cfg.taste_lin * r);
        let dis = if self.h == stat { data.cfg.taste_dis0 } else { 0.0 };
        1.0 + eff - dis
    }
}

/// Battle-level context affecting `Ks` (level cap), `fn` (elite rank cap), `Wt` (HP_BOOST),
/// shiny dex bonuses, and active weather/night.
#[derive(Clone, Debug, Default)]
pub struct StatContext {
    /// `adv.event?.level ?? adv.zone?.level`
    pub zone_level_cap: Option<i32>,
    /// `adv.zone?.elite || adv.league?.tier || 0`
    pub elite_tier_cap: u8,
    /// `T.adv?.zone && !T.adv.zone.mch` => false (`Wt = 1.0`), else true (`Wt = HP_BOOST`)
    pub use_hp_boost: bool,
    /// Per-region shiny dex bonus for player's own mons (`isMine == true`).
    /// Empty map means 0% shiny dex bonus (matching freshState with empty dex).
    pub shiny_bonus_by_region: std::collections::HashMap<String, f64>,
    /// Optional flat override for ally shiny bonus (used if caller passes explicit uniform bonus).
    pub ally_shiny_bonus_override: Option<f64>,
}

#[derive(Clone, Debug)]
pub struct Mon {
    pub uid: String,
    pub id: i32,
    pub level: i32,
    pub xp: i64,
    pub rank: u8,
    pub shiny: bool,
    pub foe: bool,
    pub mine: bool,
    pub stat_mult: f64,
    pub hp_mult: f64,
    pub elite: u8,
    pub taste: Option<TasteSpec>,
    pub ban: Vec<u16>,
    pub hp: Option<i32>,
    pub status: StatusKind,
    pub sleep: i32,
    pub confused: i32,
    pub bit: i32,
    pub lost: i32,
    pub st_cap: Option<i32>,
    pub lock_cd: i32,
    pub rage: i32,
    pub rage_max: i32,
    pub miss_pity: bool,
    pub nocatch: bool,
    pub spirit: bool,
    pub veiled: bool,
    pub aura: f64,
}

impl Mon {
    pub fn new_ally(
        uid: String,
        id: i32,
        level: i32,
        rank: u8,
        shiny: bool,
        taste: Option<TasteSpec>,
        ban: Vec<u16>,
    ) -> Self {
        Self {
            uid,
            id,
            level,
            xp: 0,
            rank,
            shiny,
            foe: false,
            mine: true,
            stat_mult: 1.0,
            hp_mult: 1.0,
            elite: 0,
            taste,
            ban,
            hp: None,
            status: StatusKind::None,
            sleep: 0,
            confused: 0,
            bit: 0,
            lost: 0,
            st_cap: None,
            lock_cd: 0,
            rage: 0,
            rage_max: 0,
            miss_pity: false,
            nocatch: false,
            spirit: false,
            veiled: false,
            aura: 1.0,
        }
    }

    pub fn new_foe(uid: String, id: i32, level: i32, shiny: bool) -> Self {
        Self {
            uid,
            id,
            level,
            xp: 0,
            rank: 0,
            shiny,
            foe: true,
            mine: false,
            stat_mult: 1.0,
            hp_mult: 1.0,
            elite: 0,
            taste: None,
            ban: Vec::new(),
            hp: None,
            status: StatusKind::None,
            sleep: 0,
            confused: 0,
            bit: 0,
            lost: 0,
            st_cap: None,
            lock_cd: 0,
            rage: 0,
            rage_max: 0,
            miss_pity: false,
            nocatch: false,
            spirit: false,
            veiled: false,
            aura: 1.0,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ComputedStats {
    pub hp: f64,
    pub atk: f64,
    pub def: f64,
    pub spa: f64,
    pub spd: f64,
    pub spe: f64,
}

impl ComputedStats {
    #[inline]
    pub fn total(&self) -> f64 {
        self.hp + self.atk + self.def + self.spa + self.spd + self.spe
    }
}

/// Effective level `Ks(mon)`.
#[inline]
pub fn eff_level(mon: &Mon, ctx: &StatContext) -> i32 {
    if !mon.foe {
        if let Some(cap) = ctx.zone_level_cap {
            return mon.level.min(cap);
        }
    }
    mon.level
}

/// Effective battle rank `fn(mon)`.
#[inline]
pub fn fight_rank(mon: &Mon, ctx: &StatContext, data: &GameData) -> f64 {
    let r = mon.rank as f64;
    if !mon.foe && ctx.elite_tier_cap > 0 {
        let cap = ctx.elite_tier_cap as f64;
        if r > cap {
            return cap + (r - cap) * data.cfg.elite_over;
        }
    }
    r
}

/// Shiny stat bonus `Gs(mon)`.
#[inline]
pub fn shiny_stat(mon: &Mon, ctx: &StatContext, data: &GameData) -> f64 {
    if !mon.shiny {
        return 0.0;
    }
    if data.cfg.shiny_dex_on && mon.mine {
        if let Some(ov) = ctx.ally_shiny_bonus_override {
            return ov;
        }
        if let Some(p) = data.poke(mon.id) {
            // Live `Gs`: Mega shiny dex uses the base species region, not Kalos.
            let region_id = if p.is_mega { p.base_id } else { mon.id };
            let reg = data
                .poke(region_id)
                .and_then(|base| base.region.as_deref())
                .or(p.region.as_deref());
            if let Some(reg) = reg {
                return ctx.shiny_bonus_by_region.get(reg).copied().unwrap_or(0.0);
            }
        }
        return 0.0;
    }
    data.cfg.shiny_stat_bonus
}

/// `statsOf(mon, card=false)` — exact port of `Ct(w, Ee)`.
pub fn stats_of(mon: &Mon, card: bool, ctx: &StatContext, data: &GameData) -> ComputedStats {
    let p = match data.poke(mon.id) {
        Some(p) => p,
        None => {
            return ComputedStats {
                hp: 10.0,
                atk: 10.0,
                def: 10.0,
                spa: 10.0,
                spd: 10.0,
                spe: 10.0,
            }
        }
    };
    let lv = if card { mon.level } else { eff_level(mon, ctx) } as f64;
    let rank = if card {
        mon.rank as f64
    } else {
        fight_rank(mon, ctx, data)
    };
    let mult = (1.0 + shiny_stat(mon, ctx, data)) * mon.stat_mult * data.cfg.rank_stat.powf(rank);
    let calc = |base: i32, stat_name: &str| -> f64 {
        let tm = mon
            .taste
            .as_ref()
            .map(|t| t.mult(stat_name, data))
            .unwrap_or(1.0);
        (((2.0 * (base as f64) * lv / 100.0).floor() + 5.0) * mult * tm).floor()
    };
    let hp = (((2.0 * (p.stats.hp as f64) * lv / 100.0).floor() + lv + 10.0) * mult).floor();
    ComputedStats {
        hp,
        atk: calc(p.stats.atk, "atk"),
        def: calc(p.stats.def, "def"),
        spa: calc(p.stats.spa, "spa"),
        spd: calc(p.stats.spd, "spd"),
        spe: calc(p.stats.spe, "spe"),
    }
}

/// `maxHp(mon)` — exact port of `ls(w)`.
#[inline]
pub fn max_hp(mon: &Mon, ctx: &StatContext, data: &GameData) -> i32 {
    let st = stats_of(mon, false, ctx, data);
    let lv = eff_level(mon, ctx) as f64;
    let bt = (1.0 + data.cfg.hp_level_scale * lv / 100.0).min(data.cfg.hp_level_max);
    let wt = if ctx.use_hp_boost { data.cfg.hp_boost } else { 1.0 };
    (st.hp * bt * wt * mon.hp_mult).floor() as i32
}

#[inline]
pub fn cur_hp(mon: &Mon, ctx: &StatContext, data: &GameData) -> i32 {
    let m = max_hp(mon, ctx, data);
    match mon.hp {
        None => m,
        Some(h) => h.min(m),
    }
}

/// Status stat multiplier `Yn(mon, stat)`.
#[inline]
pub fn status_stat_mult(status: StatusKind, stat: &str, data: &GameData) -> f64 {
    match (status, stat) {
        (StatusKind::Burn, "atk") => data.cfg.status_stat_burn,
        (StatusKind::Poison, "spa") => data.cfg.status_stat_poison,
        (StatusKind::Sleep, "def") => data.cfg.status_stat_sleep,
        (StatusKind::Freeze, "spd") => data.cfg.status_stat_freeze,
        _ => 1.0,
    }
}

/// `movePower(move_idx)` — exact port of `ys(w, Ee)`.
pub fn move_power(mv: &MoveEntry, data: &GameData) -> f64 {
    if let Some(sp) = mv.signature_power {
        return sp;
    }
    if let Some(op) = mv.override_power {
        return op;
    }
    match &mv.multi_hit {
        crate::data::MultiHitSpec::None => mv.raw_power,
        crate::data::MultiHitSpec::Fixed(n) => mv.raw_power * (*n as f64),
        crate::data::MultiHitSpec::TwoToFive => {
            let avg_hits: f64 = data
                .cfg
                .multi_hit_odds
                .iter()
                .enumerate()
                .map(|(i, &p)| p * ((i + 2) as f64))
                .sum();
            mv.raw_power * avg_hits
        }
        crate::data::MultiHitSpec::Powers(arr) => arr.iter().sum(),
    }
}

/// `minPower(move_idx)` — exact port of `ds(w)` in Game.
pub fn min_power(mv: &MoveEntry, data: &GameData) -> f64 {
    if matches!(mv.multi_hit, crate::data::MultiHitSpec::TwoToFive) {
        2.0 * mv.raw_power
    } else {
        move_power(mv, data)
    }
}

/// `hitPowers(move_idx, rng)` — exact port of `Xs(w)`.
pub fn hit_powers(mv: &MoveEntry, data: &GameData, rng: &mut AwayDice) -> Option<Vec<f64>> {
    match &mv.multi_hit {
        crate::data::MultiHitSpec::None => None,
        crate::data::MultiHitSpec::Powers(arr) => Some(arr.clone()),
        crate::data::MultiHitSpec::Fixed(n) => Some(vec![mv.raw_power; *n as usize]),
        crate::data::MultiHitSpec::TwoToFive => {
            let mut roll = rng.next_f64();
            let mut hits = 2usize;
            for (k, &odd) in data.cfg.multi_hit_odds.iter().enumerate() {
                roll -= odd;
                if roll > 0.0 {
                    hits = k + 3;
                } else {
                    break;
                }
            }
            Some(vec![mv.raw_power; hits])
        }
    }
}

/// `moveAcc(move_idx)` — exact port of `Yn(w, Ee)` in Game.
pub fn move_acc(mv: &MoveEntry, data: &GameData) -> f64 {
    let p = move_power(mv, data);
    if p <= 0.0 {
        return mv.raw_acc;
    }
    let [a, b, k] = data.cfg.acc_curve;
    100.0 - (100.0 - k) * ((p - a).max(0.0) / (b - a)).min(1.0)
}

/// Filtered learnset `za(mon)` respecting `mon.ban`.
pub fn learn_of<'a>(mon: &Mon, p: &'a PokemonEntry, data: &GameData) -> Vec<(i32, u16)> {
    if mon.ban.is_empty() {
        return p.learn_all.clone();
    }
    let filtered: Vec<(i32, u16)> = p
        .learn_all
        .iter()
        .copied()
        .filter(|&(_, mid)| !mon.ban.contains(&mid))
        .collect();
    let has_damaging = filtered
        .iter()
        .any(|&(lv, mid)| lv <= mon.level && move_power(&data.moves[mid as usize], data) > 0.0);
    if has_damaging {
        filtered
    } else {
        p.learn_all.clone()
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ChosenMove {
    pub idx: u16,
    pub ty: u8,
    pub cat: MoveCat,
    pub power: f64,
    pub acc: f64,
    pub typeless: bool,
}

pub fn struggle_move(data: &GameData) -> ChosenMove {
    let mv = &data.moves[data.struggle_idx as usize];
    ChosenMove {
        idx: data.struggle_idx,
        ty: mv.ty,
        cat: mv.cat,
        power: move_power(mv, data),
        acc: move_acc(mv, data),
        typeless: true,
    }
}

fn make_chosen(idx: u16, data: &GameData) -> ChosenMove {
    let mv = &data.moves[idx as usize];
    ChosenMove {
        idx,
        ty: mv.ty,
        cat: mv.cat,
        power: move_power(mv, data),
        acc: move_acc(mv, data),
        typeless: false,
    }
}

/// `Game.mainMove(mon)` — exact port of `as(w)`.
pub fn main_move(mon: &Mon, data: &GameData) -> ChosenMove {
    let p = match data.poke(mon.id) {
        Some(p) => p,
        None => return struggle_move(data),
    };
    let mut best_idx: Option<u16> = None;
    let mut best_score = -1.0_f64;
    let mut last_idx: Option<u16> = None;
    for (lv, mid) in learn_of(mon, p, data) {
        if lv > mon.level {
            continue;
        }
        last_idx = Some(mid);
        let mv = &data.moves[mid as usize];
        if mv.blacklisted {
            continue;
        }
        let pw = move_power(mv, data);
        if pw <= 0.0 {
            continue;
        }
        let stab = if p.has_type(mv.ty) { 1.5 } else { 1.0 };
        let atk_base = if mv.cat == MoveCat::Phys {
            p.stats.atk as f64
        } else {
            p.stats.spa as f64
        };
        let sc = pw * move_acc(mv, data) / 100.0 * stab * atk_base;
        if sc > best_score {
            best_score = sc;
            best_idx = Some(mid);
        }
    }
    if let Some(id) = best_idx {
        make_chosen(id, data)
    } else if let Some(id) = last_idx {
        let mv = &data.moves[id as usize];
        ChosenMove {
            idx: id,
            ty: mv.ty,
            cat: mv.cat,
            power: 0.0,
            acc: move_acc(mv, data),
            typeless: false,
        }
    } else {
        struggle_move(data)
    }
}

/// `Game.bestMoveAgainst(mon, defTypes)` — exact port of `vs(w, Ee)`.
pub fn best_move_against(mon: &Mon, def_types: &[u8], data: &GameData) -> ChosenMove {
    let p = match data.poke(mon.id) {
        Some(p) => p,
        None => return struggle_move(data),
    };
    let mut best_idx: Option<u16> = None;
    let mut best_score = -1.0_f64;
    for (lv, mid) in learn_of(mon, p, data) {
        if lv > mon.level {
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
        let raw_eff = data.type_eff(mv.ty, def_types, true);
        let stab = if p.has_type(mv.ty) { 1.5 } else { 1.0 };
        let atk_base = if mv.cat == MoveCat::Phys {
            p.stats.atk as f64
        } else {
            p.stats.spa as f64
        };
        let sc = pw * move_acc(mv, data) / 100.0 * stab * raw_eff * atk_base;
        if sc > best_score {
            best_score = sc;
            best_idx = Some(mid);
        }
    }
    match best_idx {
        Some(id) if best_score > 0.0 => make_chosen(id, data),
        _ => main_move(mon, data),
    }
}

/// `Adventure.gn(attacker, targets)` — picks best expected-damage move against target(s).
pub fn choose_move(
    att: &Mon,
    targets: &[&Mon],
    weather: Option<&str>,
    is_night: bool,
    ctx: &StatContext,
    data: &GameData,
) -> ChosenMove {
    let p = match data.poke(att.id) {
        Some(p) => p,
        None => return struggle_move(data),
    };
    let att_st = stats_of(att, false, ctx, data);
    let att_lv = eff_level(att, ctx) as f64;
    let tgt_info: Vec<(&[u8], f64, f64)> = targets
        .iter()
        .map(|t| {
            let ts = stats_of(t, false, ctx, data);
            let types = data.poke(t.id).map(|tp| tp.type_slice()).unwrap_or(&[]);
            (
                types,
                ts.def * status_stat_mult(t.status, "def", data),
                ts.spd * status_stat_mult(t.status, "spd", data),
            )
        })
        .collect();

    let mut best_idx: Option<u16> = None;
    let mut best_score = 0.0_f64;
    let mut had_any_damaging = false;

    for (lv, mid) in learn_of(att, p, data) {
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
        had_any_damaging = true;
        let is_phys = mv.cat == MoveCat::Phys;
        let atk_v = if is_phys {
            att_st.atk * status_stat_mult(att.status, "atk", data)
        } else {
            att_st.spa * status_stat_mult(att.status, "spa", data)
        };
        let stab = if p.has_type(mv.ty) { 1.5 } else { 1.0 };
        let wm = data.weather_damage_mult(weather, is_night, mv.ty);
        let ks = move_acc(mv, data) / 100.0 * stab * wm;
        let mut score = 0.0_f64;
        for &(t_types, t_def, t_spd) in &tgt_info {
            let def_v = (if is_phys { t_def } else { t_spd }).max(1.0);
            let eff = data.type_eff(mv.ty, t_types, false);
            score += ((2.0 * att_lv / 5.0 + 2.0) * pw * atk_v / def_v / 50.0 + 2.0) * ks * eff;
        }
        if score > best_score {
            best_score = score;
            best_idx = Some(mid);
        }
    }

    match best_idx {
        Some(id) => make_chosen(id, data),
        None => {
            if had_any_damaging {
                struggle_move(data)
            } else {
                best_move_against(att, tgt_info[0].0, data)
            }
        }
    }
}

/// Exact port of `Adventure.qs(att, def, move, eff, crit, roll)`.
#[allow(clippy::too_many_arguments)]
pub fn calc_damage(
    att: &Mon,
    def: &Mon,
    mv: ChosenMove,
    eff: f64,
    crit: bool,
    roll: f64,
    weather: Option<&str>,
    is_night: bool,
    ctx: &StatContext,
    data: &GameData,
) -> i32 {
    let att_st = stats_of(att, false, ctx, data);
    let def_st = stats_of(def, false, ctx, data);
    let is_phys = mv.cat == MoveCat::Phys;
    let atk_v = if is_phys {
        att_st.atk * status_stat_mult(att.status, "atk", data)
    } else {
        att_st.spa * status_stat_mult(att.status, "spa", data)
    };
    let def_v = if is_phys {
        def_st.def * status_stat_mult(def.status, "def", data)
    } else {
        def_st.spd * status_stat_mult(def.status, "spd", data)
    };
    let os = if mv.typeless {
        1.0
    } else {
        let stab = data
            .poke(att.id)
            .map(|p| if p.has_type(mv.ty) { 1.5 } else { 1.0 })
            .unwrap_or(1.0);
        stab * data.weather_damage_mult(weather, is_night, mv.ty)
    };
    let att_lv = eff_level(att, ctx) as f64;
    let def_lv = eff_level(def, ctx) as f64;
    let cs = (2.0 * att_lv / 5.0 + 2.0) * mv.power * atk_v / def_v / 50.0 + 2.0;
    let pt = data.cfg.level_gap.powf(att_lv - def_lv);
    let crit_m = if crit { data.cfg.crit_mult } else { 1.0 };
    ((cs * os * eff * pt * crit_m * roll).floor() as i32).max(1)
}

/// `Adventure.canGet(mon, status)` — exact port of `STATUS.canGet(j)`.
pub fn can_get_status(mon: &Mon, st: StatusKind, data: &GameData) -> bool {
    if st == StatusKind::Confusion {
        return mon.confused <= 0;
    }
    if mon.status != StatusKind::None {
        return false;
    }
    if matches!(st, StatusKind::Sleep | StatusKind::Freeze) && mon.lock_cd > 0 {
        return false;
    }
    let p = match data.poke(mon.id) {
        Some(p) => p,
        None => return true,
    };
    let immune_ty_names: &[&str] = match st {
        StatusKind::Burn => &["fire"],
        StatusKind::Poison => &["poison", "steel"],
        StatusKind::Freeze => &["ice"],
        _ => &[],
    };
    for &tname in immune_ty_names {
        if let Some(&ti) = data.type_by_name.get(tname) {
            if p.has_type(ti) {
                return false;
            }
        }
    }
    true
}

/// `Adventure.ko(att, def)` — finds status move (power == 0) that can affect `def`.
pub fn pick_status_move(att: &Mon, def: &Mon, data: &GameData) -> Option<(u16, StatusKind, f64)> {
    let p = data.poke(att.id)?;
    let def_types = data.poke(def.id)?.type_slice();
    let mut found = None;
    for (lv, mid) in learn_of(att, p, data) {
        if lv > att.level {
            continue;
        }
        let mv = &data.moves[mid as usize];
        if move_power(mv, data) > 0.0 {
            continue;
        }
        if let Some((st_kind, raw_ch, _)) = mv.status_effect {
            if can_get_status(def, st_kind, data) && data.type_eff(mv.ty, def_types, true) != 0.0 {
                let acc = if mv.raw_acc > 0.0 { mv.raw_acc } else { raw_ch };
                let chance = acc.min(mv.status_cap);
                found = Some((mid, st_kind, chance));
            }
        }
    }
    found
}

/// `Adventure.To(mon, target, override_move)` — riposte move selector.
pub fn riposte_move(
    mon: &Mon,
    target: Option<&Mon>,
    override_mv: Option<u16>,
    weather: Option<&str>,
    is_night: bool,
    ctx: &StatContext,
    data: &GameData,
) -> ChosenMove {
    let target_types: &[u8] = target
        .and_then(|t| data.poke(t.id))
        .map(|p| p.type_slice())
        .unwrap_or(&[]);
    if let Some(ov) = override_mv {
        let mv = &data.moves[ov as usize];
        if target.is_none() || data.type_eff(mv.ty, target_types, true) != 0.0 {
            return make_chosen(ov, data);
        }
    }
    let na = target.map(|t| choose_move(mon, &[t], weather, is_night, ctx, data));
    let p = match data.poke(mon.id) {
        Some(p) => p,
        None => return na.unwrap_or_else(|| struggle_move(data)),
    };
    let mut cands: Vec<u16> = learn_of(mon, p, data)
        .into_iter()
        .filter(|&(lv, mid)| {
            if lv > mon.level {
                return false;
            }
            let mv = &data.moves[mid as usize];
            if mv.blacklisted || move_power(mv, data) <= 0.0 {
                return false;
            }
            if let Some(ref m) = na {
                if mid == m.idx {
                    return false;
                }
            }
            data.type_eff(mv.ty, target_types, true) != 0.0
        })
        .map(|(_, mid)| mid)
        .collect();

    let non_stab: Vec<u16> = cands
        .iter()
        .copied()
        .filter(|&mid| !p.has_type(data.moves[mid as usize].ty))
        .collect();
    let pool = if !non_stab.is_empty() {
        non_stab
    } else {
        std::mem::take(&mut cands)
    };
    if pool.is_empty() {
        return na.unwrap_or_else(|| struggle_move(data));
    }
    let mut sorted = pool;
    sorted.sort_by(|&a, &b| {
        move_power(&data.moves[a as usize], data)
            .partial_cmp(&move_power(&data.moves[b as usize], data))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    make_chosen(sorted[0], data)
}

/// `Adventure.zo(mon, target)` — legend zone default STAB median-power counter move.
pub fn zone_counter_move(
    mon: &Mon,
    target: &Mon,
    weather: Option<&str>,
    is_night: bool,
    ctx: &StatContext,
    data: &GameData,
) -> ChosenMove {
    let p = match data.poke(mon.id) {
        Some(p) => p,
        None => return riposte_move(mon, Some(target), None, weather, is_night, ctx, data),
    };
    let target_types = data
        .poke(target.id)
        .map(|tp| tp.type_slice())
        .unwrap_or(&[]);
    let mut seen = Vec::new();
    for (lv, mid) in learn_of(mon, p, data) {
        if lv > mon.level {
            continue;
        }
        let mv = &data.moves[mid as usize];
        if mv.blacklisted || move_power(mv, data) <= 0.0 {
            continue;
        }
        if p.has_type(mv.ty)
            && data.type_eff(mv.ty, target_types, true) != 0.0
            && !seen.contains(&mid)
        {
            seen.push(mid);
        }
    }
    if seen.is_empty() {
        return riposte_move(mon, Some(target), None, weather, is_night, ctx, data);
    }
    seen.sort_by(|&a, &b| {
        move_power(&data.moves[a as usize], data)
            .partial_cmp(&move_power(&data.moves[b as usize], data))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mid = seen[(seen.len() - 1) >> 1];
    make_chosen(mid, data)
}

/// `Adventure.rankAura(team)` — exact port of `nn(u)`.
pub fn rank_aura(team: &[Mon], data: &GameData) -> f64 {
    let x = data.cfg.legend_aura;
    if x == 0.0 || team.is_empty() {
        return 1.0;
    }
    let max_lv = data.cfg.max_level as f64;
    let sum: f64 = team
        .iter()
        .map(|m| {
            if m.shiny {
                1.0
            } else {
                let lv = (m.level as f64).min(max_lv);
                ((lv / max_lv) * data.cfg.rank_stat.powi(m.rank as i32)).max(1.0)
            }
        })
        .sum();
    (sum / (team.len() as f64)).powf(x)
}

/// `Adventure.ht(att, def, override_move)` — expected single-hit damage for counterParts.
fn expected_hit(
    att_orig: &Mon,
    def: &Mon,
    override_mv: Option<u16>,
    ctx: &StatContext,
    data: &GameData,
) -> f64 {
    let mut att_clone;
    let att = if att_orig.id == DITTO_ID && def.id != DITTO_ID {
        att_clone = att_orig.clone();
        att_clone.id = def.id;
        &att_clone
    } else {
        att_orig
    };
    let p = match data.poke(att.id) {
        Some(p) => p,
        None => return 0.0,
    };
    let def_types = match data.poke(def.id) {
        Some(dp) => dp.type_slice(),
        None => return 0.0,
    };
    let nt = stats_of(att, false, ctx, data);
    let ga = stats_of(def, false, ctx, data);
    let list: Vec<(i32, u16)> = match override_mv {
        Some(m) => vec![(0, m)],
        None => learn_of(att, p, data),
    };
    let mut best = 0.0_f64;
    for (lv, mid) in list {
        if lv > att.level {
            continue;
        }
        let mv = &data.moves[mid as usize];
        if override_mv.is_none() && mv.blacklisted {
            continue;
        }
        let pw = move_power(mv, data);
        if pw <= 0.0 {
            continue;
        }
        let is_phys = mv.cat == MoveCat::Phys;
        let pt = (2.0 * (att.level as f64) / 5.0 + 2.0)
            * pw
            * (if is_phys { nt.atk } else { nt.spa })
            / (if is_phys { ga.def } else { ga.spd }).max(1.0)
            / 50.0
            + 2.0;
        let stab = if p.has_type(mv.ty) { 1.5 } else { 1.0 };
        let sc = pt * move_acc(mv, data) / 100.0 * stab * data.type_eff(mv.ty, def_types, false);
        if sc > best {
            best = sc;
        }
    }
    best * data.cfg.level_gap.powi(att.level - def.level)
}

#[derive(Clone, Copy, Debug, Default)]
pub struct CounterParts {
    pub value: f64,
    pub dot: f64,
    pub para: f64,
}

/// `Adventure.counterParts(mon, foe)` — exact port of `Vs(u, x, We=x.level)`.
pub fn counter_parts(
    mon: &Mon,
    foe: &Mon,
    is_boss: bool,
    ctx: &StatContext,
    data: &GameData,
) -> CounterParts {
    let mut na = mon.clone();
    na.level = mon.level.min(foe.level);
    na.hp = None;
    na.status = StatusKind::None;
    na.foe = true;
    na.mine = true;

    let mut ie = foe.clone();
    ie.foe = true;

    if !is_boss {
        let mhp = max_hp(&na, ctx, data) as f64;
        let denom = (mhp / 10.0).max(expected_hit(&ie, &na, None, ctx, data)).max(1.0);
        return CounterParts {
            value: expected_hit(&na, &ie, None, ctx, data) * mhp / denom,
            dot: 0.0,
            para: 0.0,
        };
    }

    // Boss incoming damage Ut(ie, na)
    let lz = data.legend_zones.get(&ie.id);
    let na_types = data.poke(na.id).map(|p| p.type_slice()).unwrap_or(&[]);
    let burst_immune = lz
        .and_then(|z| z.burst)
        .map(|b| data.type_eff(data.moves[b as usize].ty, na_types, true) == 0.0)
        .unwrap_or(false);
    let counter_mv = match lz {
        Some(z) if z.counter.is_none() => zone_counter_move(&ie, &na, None, false, ctx, data),
        Some(z) => riposte_move(&ie, Some(&na), z.counter, None, false, ctx, data),
        None => riposte_move(&ie, Some(&na), None, None, false, ctx, data),
    };
    let burst_mv_idx = match lz.and_then(|z| z.burst) {
        Some(b) if !burst_immune => b,
        _ => choose_move(&ie, &[&na], None, false, ctx, data).idx,
    };
    let ts = data.cfg.team_size as f64;
    let ut = expected_hit(&ie, &na, None, ctx, data) / ts
        + data.cfg.legend_counter * expected_hit(&ie, &na, Some(counter_mv.idx), ctx, data)
        + ts / (data.cfg.legend_rage as f64)
            * data.cfg.legend_burst
            * expected_hit(&ie, &na, Some(burst_mv_idx), ctx, data);

    let nt = (max_hp(&na, ctx, data) as f64) / ut.max(1.0);

    // Status DOT/para value Qt(na, ie)
    let (dot, para) = if !can_get_status(&ie, StatusKind::Poison, data)
        && !can_get_status(&ie, StatusKind::Burn, data)
    {
        (0.0, 0.0)
    } else {
        let hp_mult = if ie.elite > 0 {
            if let Some(z) = data.legend_zones.get(&ie.id) {
                z.elite_knobs
                    .get(&(ie.id, ie.elite, false))
                    .map(|k| k.hp)
                    .unwrap_or(6.0)
            } else {
                6.0
            }
        } else if let Some(z) = data.legend_zones.get(&ie.id) {
            z.knobs
                .get(&ie.id)
                .map(|k| k.hp)
                .unwrap_or(data.cfg.legend_hp)
        } else {
            let bst = data.poke(ie.id).map(|p| p.bst as f64).unwrap_or(500.0);
            let adj = data.cfg.raid_boss_adj.get(&ie.id).copied().unwrap_or(1.0);
            data.cfg.raid_boss_hp * (data.cfg.raid_boss_bst_ref / bst).powf(data.cfg.raid_boss_hp_exp) * adj
        };
        let hurt_div = if ie.elite > 0 {
            data.cfg
                .elite_hurt
                .get(&ie.elite)
                .copied()
                .unwrap_or(data.cfg.boss_hurt)
        } else {
            data.cfg.boss_hurt
        };
        let dt = (max_hp(&ie, ctx, data) as f64)
            * (1.0 + data.cfg.enemy_hp_per_ally * (ts - 1.0))
            * hp_mult
            / hurt_div;

        let ht_st = pick_status_move(&na, &ie, data);
        let fs_mv = choose_move(&na, &[&ie], None, false, ctx, data);
        let cs = if ht_st.is_some() {
            data.cfg.status_move_chance
        } else {
            0.0
        };
        let mut p_psn = 0.0;
        let mut p_brn = 0.0;
        let mut p_par = 0.0;
        if let Some((_, st, ch)) = ht_st {
            match st {
                StatusKind::Poison => p_psn += cs * ch / 100.0,
                StatusKind::Burn => p_brn += cs * ch / 100.0,
                StatusKind::Paralysis => p_par += cs * ch / 100.0,
                _ => {}
            }
        }
        if let Some((st, raw_ch, _)) = data.moves[fs_mv.idx as usize].status_effect {
            if can_get_status(&ie, st, data) {
                let cap = data.moves[fs_mv.idx as usize].status_cap;
                let add = (1.0 - cs) * fs_mv.acc / 100.0 * raw_ch.min(cap) / 100.0;
                match st {
                    StatusKind::Poison => p_psn += add,
                    StatusKind::Burn => p_brn += add,
                    StatusKind::Paralysis => p_par += add,
                    _ => {}
                }
            }
        }
        let edge_avg = {
            let n = data.cfg.status_resist.edge_lands.max(1);
            let mut s = 0.0;
            for k in 0..n {
                s += data
                    .cfg
                    .status_resist
                    .step
                    .powi(k as i32)
                    .max(data.cfg.status_resist.floor);
            }
            s / (n as f64)
        };
        let resist = |st: StatusKind| -> f64 {
            let e_res = if ie.elite > 0 {
                data.cfg.elite_resist.get(&ie.elite).copied().unwrap_or(1.0)
            } else {
                1.0
            };
            let sr = if st.is_resist_tracked(&data.cfg.status_resist) {
                edge_avg
            } else {
                1.0
            };
            e_res * sr
        };
        let dn = |q: f64, turns: f64, st: StatusKind| -> f64 {
            let bo = q * resist(st);
            if turns > 0.0 {
                turns * bo / (turns * bo + 1.0)
            } else {
                (bo / data.cfg.status_sure).min(1.0)
            }
        };
        let para_turns = if !data.cfg.boss_fade_para.is_empty() {
            let n = data.cfg.status_resist.edge_lands.max(1);
            let mut s = 0.0;
            for k in 1..=n {
                let idx = k.min(data.cfg.boss_fade_para.len()) - 1;
                s += data.cfg.boss_fade_para[idx] as f64;
            }
            s / (n as f64)
        } else {
            data.cfg.status_para_turns as f64
        };
        (
            dt * dn(p_psn + p_brn, data.cfg.boss_dot_turns as f64, StatusKind::Poison),
            dt * dn(p_par, para_turns, StatusKind::Paralysis),
        )
    };

    CounterParts {
        value: expected_hit(&na, &ie, None, ctx, data) * nt,
        dot: dot * nt,
        para: para * nt,
    }
}
