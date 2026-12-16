//! Exact bit-for-bit port of Poke'Catch's `fixedRoll` (`Ro`/`jo`) and `awayDice` (SFC32).

/// Compute `jo(input)` with the 4-word salt `fo` extracted from the client bundle.
pub fn hash53(input: &str, fo: [u32; 4]) -> f64 {
    let mut h1: u32 = 1779033703u32 ^ ((fo[0] << 16) | fo[1]);
    let mut h2: u32 = 3144134277u32 ^ ((fo[2] << 16) | fo[3]);
    for unit in input.encode_utf16() {
        let ch = unit as u32;
        h1 = (h1 ^ ch).wrapping_mul(2654435761);
        h2 = (h2 ^ ch).wrapping_mul(1597334677);
    }
    h1 = (h1 ^ (h1 >> 16)).wrapping_mul(2246822507)
        ^ (h2 ^ (h2 >> 13)).wrapping_mul(3266489909);
    h2 = (h2 ^ (h2 >> 16)).wrapping_mul(2246822507)
        ^ (h1 ^ (h1 >> 13)).wrapping_mul(3266489909);
    let top = (h2 & 2097151) as f64;
    let bot = h1 as f64;
    (4294967296.0 * top + bot) / 9007199254740992.0
}

/// Compute `Game.fixedRoll(domain, key, draw)` given `trainer_key` (`"${since}:${id}"`, usually `":"`).
pub fn fixed_roll(trainer_key: &str, domain: &str, key: &str, draw: u32, fo: [u32; 4]) -> f64 {
    let s = format!("{}|{}|{}|{}", trainer_key, domain, key, draw);
    hash53(&s, fo)
}

/// Deterministic SFC32 PRNG matching `Game.awayDice(key)`.
#[derive(Clone, Debug)]
pub struct AwayDice {
    a: u32,
    b: u32,
    c: u32,
    d: u32,
    pub calls: u64,
}

impl AwayDice {
    pub fn new(trainer_key: &str, key: &str, fo: [u32; 4]) -> Self {
        let mut s = [0u32; 4];
        for i in 0..4u32 {
            let v = (fixed_roll(trainer_key, "away", key, i, fo) * 4294967296.0).floor();
            // JS `Math.floor(x) | 0` then unsigned view `(x >>> 0)`
            s[i as usize] = (v as i64) as u32;
        }
        Self {
            a: s[0],
            b: s[1],
            c: s[2],
            d: s[3],
            calls: 0,
        }
    }

    #[inline]
    pub fn next_f64(&mut self) -> f64 {
        let t = self.a.wrapping_add(self.b).wrapping_add(self.d);
        self.d = self.d.wrapping_add(1);
        self.a = self.b ^ (self.b >> 9);
        self.b = self.c.wrapping_add(self.c << 3);
        self.c = self.c.rotate_left(21).wrapping_add(t);
        self.calls += 1;
        (t as f64) / 4294967296.0
    }

    /// Inclusive integer range `[lo, hi]`, matching `Game.rand(lo, hi)`.
    #[inline]
    pub fn rand_int(&mut self, lo: i32, hi: i32) -> i32 {
        lo + (self.next_f64() * ((hi - lo + 1) as f64)).floor() as i32
    }

    /// Uniform index in `0..len`, matching `Game.pick(arr)` (ALWAYS consumes 1 RNG call when len > 0!).
    #[inline]
    pub fn pick_idx(&mut self, len: usize) -> usize {
        if len == 0 {
            return 0;
        }
        let idx = (self.next_f64() * (len as f64)).floor() as usize;
        idx.min(len - 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FO: [u32; 4] = [24348, 41597, 15337, 49222];

    #[test]
    fn matches_js_fixed_roll_and_away_dice_bit_for_bit() {
        let expected_rolls = [
            0.6189647899900402_f64,
            0.7531850038818212_f64,
            0.38790312956803585_f64,
            0.5826051613560242_f64,
        ];
        for (i, &exp) in expected_rolls.iter().enumerate() {
            let got = fixed_roll(":", "away", "pcwr|zone:150|1000", i as u32, FO);
            assert!(
                (got - exp).abs() < 1e-15,
                "fixed_roll[{}]: got {} != exp {}",
                i,
                got,
                exp
            );
        }

        let expected_dice = [
            0.9547549549024552_f64,
            0.8264314578846097_f64,
            0.08097868598997593_f64,
            0.31224138545803726_f64,
            0.7630139254033566_f64,
            0.2677709376439452_f64,
            0.6516674235463142_f64,
            0.3011947222985327_f64,
            0.5866594684775919_f64,
            0.38420198927633464_f64,
            0.7691468831617385_f64,
            0.6275692919734865_f64,
            0.7592105546500534_f64,
            0.2568705454468727_f64,
            0.9272889904677868_f64,
            0.1092232137452811_f64,
        ];
        let mut dice = AwayDice::new(":", "pcwr|zone:150|1000", FO);
        for (i, &exp) in expected_dice.iter().enumerate() {
            let got = dice.next_f64();
            assert!(
                (got - exp).abs() < 1e-15,
                "awayDice[{}]: got {} != exp {}",
                i,
                got,
                exp
            );
        }
    }
}
