//! Vitesse sans coupure, hauteur comprise, comme un disque. WebKit coupe le son un instant à chaque changement de vitesse :
//! il ne change donc la sienne que rarement, et c'est ici que la vitesse entendue suit le curseur. Le son capté passe
//! par une réserve relue à la vitesse voulue ; elle couvre les silences que WebKit laisse en changeant de vitesse.

const MEMORY_SECONDS: f32 = 8.0;
const RESERVE_SECONDS: f32 = 0.6;
/// À la reprise, le son repart dès ce peu de réserve : attendre la réserve entière retarderait chaque lecture.
/// Elle se reconstitue ensuite doucement ; seul un vrai trou en cours de lecture la fait attendre en entier.
const START_SECONDS: f32 = 0.08;
/// Après un trou en pleine lecture, le son repart dès ce peu : attendre la réserve entière allongerait la coupure.
const RESTART_SECONDS: f32 = 0.1;
/// Plus vite que le lecteur, la lecture vide la réserve : sous ce seuil elle est bridée à la vitesse du lecteur,
/// pour garder de quoi couvrir le silence qu'il laisse en changeant de vitesse.
const GUARD_SECONDS: f32 = 0.3;
/// Un titre lancé ou un saut vide la réserve au premier silence du lecteur ; passé ce délai, la demande est oubliée.
const CUT_TIMEOUT_SECONDS: f32 = 4.0;
/// Au-delà, la réserve saute en avant par un fondu plutôt que de laisser le retard grandir.
const EXCESS_SECONDS: f32 = 0.5;
const SKIP_FADE_SECONDS: f32 = 0.04;
const FADE_SECONDS: f32 = 0.01;
const GLIDE_SECONDS: f32 = 0.05;
/// Correction douce de la réserve, en part de la vitesse : assez faible pour ne pas s'entendre comme un pleurage.
const SERVO_LIMIT: f64 = 0.012;
/// Un silence exact de cette durée marque le moment où WebKit a pris sa nouvelle vitesse.
const SWITCH_GAP_SECONDS: f32 = 0.004;
const SWITCH_TIMEOUT_SECONDS: f32 = 2.5;
/// En pause, le reste de la réserve n'est pas joué une fois le lecteur muet depuis ce temps.
const PAUSE_SECONDS: f32 = 0.04;
const LOWEST: f32 = 0.25;
const HIGHEST: f32 = 4.0;

pub(crate) struct Speed {
    sample_rate: f32,
    memory: Vec<[f32; 2]>,
    rates: Vec<f32>,
    write: u64,
    read: f64,
    on: bool,
    playing: bool,
    target: f32,
    glide: f64,
    source: f32,
    pending: Option<(f32, u32)>,
    zero_run: u32,
    filling: bool,
    quick_start: bool,
    gain: f32,
    skip: Option<(f64, u32)>,
    /// Trames restantes pendant lesquelles le prochain silence du lecteur vide la réserve.
    cut: u32,
}

impl Speed {
    pub(crate) fn new(sample_rate: f32) -> Self {
        let length = (MEMORY_SECONDS * sample_rate).ceil().max(16.0) as usize;
        Self {
            sample_rate,
            memory: vec![[0.0; 2]; length],
            rates: vec![1.0; length],
            write: 0,
            read: 0.0,
            on: false,
            playing: false,
            target: 1.0,
            glide: 1.0,
            source: 1.0,
            pending: None,
            zero_run: 0,
            filling: true,
            quick_start: true,
            gain: 0.0,
            skip: None,
            cut: 0,
        }
    }

    /// L'utilisateur change de titre ou de position : la fin de l'ancien passage n'a plus à être entendue.
    pub(crate) fn expect_cut(&mut self) {
        self.cut = self.frames(CUT_TIMEOUT_SECONDS) as u32;
    }

    fn drop_reserve(&mut self) {
        self.read = self.write as f64;
        self.filling = true;
        self.quick_start = true;
        self.skip = None;
    }

    fn frames(&self, seconds: f32) -> f64 {
        f64::from(seconds * self.sample_rate)
    }

    /// `source` : vitesse demandée à WebKit, prise au prochain silence du flux puisque c'est là qu'il la change.
    pub(crate) fn configure(&mut self, on: bool, target: f32, source: f32, playing: bool) {
        let bound = |value: f32| if value.is_finite() { value.clamp(LOWEST, HIGHEST) } else { 1.0 };
        if on && !self.on {
            self.write = 0;
            self.read = 0.0;
            self.filling = true;
            self.quick_start = true;
            self.gain = 0.0;
            self.skip = None;
            self.source = bound(source);
            self.pending = None;
            self.glide = f64::from(bound(target));
        } else if bound(source) != self.pending.map_or(self.source, |(rate, _)| rate) {
            self.pending = Some((bound(source), 0));
        }
        self.on = on;
        self.target = bound(target);
        self.playing = playing;
    }

    pub(crate) fn is_empty(&self) -> bool {
        !self.on || self.level() < 1.0
    }

    fn level(&self) -> f64 {
        self.write as f64 - self.read
    }

    fn at(&self, position: f64) -> [f32; 2] {
        let length = self.memory.len() as u64;
        let base = position.floor();
        let t = (position - base) as f32;
        let index = base as u64;
        let pick = |offset: i64| self.memory[((index as i64 + offset).max(0) as u64 % length) as usize];
        let [a, b, c, d] = [pick(-1), pick(0), pick(1), pick(2)];
        // Interpolation de Hermite : relue lentement ou vite, la musique garde ses aigus sans grésiller.
        [0, 1].map(|channel| {
            let (p0, p1, p2, p3) = (a[channel], b[channel], c[channel], d[channel]);
            let c1 = 0.5 * (p2 - p0);
            let c2 = p0 - 2.5 * p1 + 2.0 * p2 - 0.5 * p3;
            let c3 = 0.5 * (p3 - p0) + 1.5 * (p1 - p2);
            ((c3 * t + c2) * t + c1) * t + p1
        })
    }

    fn store(&mut self, input: [f32; 2]) {
        if input == [0.0; 2] {
            self.zero_run = self.zero_run.saturating_add(1);
            if let Some((rate, _)) = self.pending
                && f64::from(self.zero_run) >= self.frames(SWITCH_GAP_SECONDS)
            {
                self.source = rate;
                self.pending = None;
            }
            return;
        }
        self.zero_run = 0;
        if let Some((rate, waited)) = self.pending {
            self.pending = if f64::from(waited) >= self.frames(SWITCH_TIMEOUT_SECONDS) {
                self.source = rate;
                None
            } else {
                Some((rate, waited + 1))
            };
        }
        let length = self.memory.len() as u64;
        let slot = (self.write % length) as usize;
        self.memory[slot] = input;
        self.rates[slot] = self.source;
        self.write += 1;
        // Réserve pleine : le plus ancien est perdu, la lecture suit.
        let room = (length - 4) as f64;
        if self.level() > room {
            self.read = self.write as f64 - room;
        }
    }

    pub(crate) fn process(&mut self, input: [f32; 2]) -> [f32; 2] {
        if !self.on {
            return input;
        }
        self.store(input);
        if self.cut > 0 {
            self.cut -= 1;
            if f64::from(self.zero_run) >= self.frames(SWITCH_GAP_SECONDS) {
                self.cut = 0;
                self.drop_reserve();
            }
        }

        let reserve = self.frames(RESERVE_SECONDS);
        let start = self.frames(if self.quick_start { START_SECONDS } else { RESTART_SECONDS });
        if self.filling && self.level() >= start {
            self.filling = false;
        }
        if !self.filling && self.level() < 4.0 {
            self.filling = true;
            self.quick_start = false;
        }
        // Le drapeau de lecture seul ne suffit pas : s'il retarde sur le lecteur, la musique serait coupée.
        let paused = !self.playing && f64::from(self.zero_run) >= self.frames(PAUSE_SECONDS);
        let audible = !paused && !self.filling;
        let fade = 1.0 / (FADE_SECONDS * self.sample_rate);
        self.gain = if audible { (self.gain + fade).min(1.0) } else { (self.gain - fade).max(0.0) };
        if self.gain == 0.0 {
            if paused {
                // En pause, ce qui restait n'est plus à jouer : la reprise repart du direct.
                self.drop_reserve();
            }
            return [0.0; 2];
        }

        let excess = self.level() - reserve;
        if self.skip.is_none() && excess > self.frames(EXCESS_SECONDS) {
            self.skip = Some((self.read + excess, 0));
        }

        self.glide += (f64::from(self.target) - self.glide) / self.frames(GLIDE_SECONDS).max(1.0);
        let produced = self.rates[(self.read.floor() as u64 % self.memory.len() as u64) as usize];
        let servo = ((excess / reserve) * 0.05).clamp(-SERVO_LIMIT, SERVO_LIMIT);
        let wanted = self.glide / f64::from(produced);
        let guard = (self.level() / self.frames(GUARD_SECONDS)).clamp(0.0, 1.0);
        let step = if wanted > 1.0 { 1.0 + (wanted - 1.0) * guard } else { wanted } * (1.0 + servo);

        let mut out = self.at(self.read);
        if let Some((ahead, elapsed)) = self.skip {
            let total = self.frames(SKIP_FADE_SECONDS).max(1.0);
            let mix = (f64::from(elapsed) / total) as f32;
            let later = self.at(ahead);
            out = [0, 1].map(|channel| out[channel] * (1.0 - mix).sqrt() + later[channel] * mix.sqrt());
            self.skip = if f64::from(elapsed + 1) >= total {
                self.read = ahead;
                None
            } else {
                Some((ahead + step, elapsed + 1))
            };
        }
        self.read = (self.read + step).min(self.write as f64 - 1.0);
        out.map(|sample| sample * self.gain)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f32 = 48_000.0;

    fn tone(index: usize) -> [f32; 2] {
        let sample = 0.3 * (index as f32 * 0.03).sin();
        [sample, sample]
    }

    fn run(speed: &mut Speed, frames: std::ops::Range<usize>, gap: Option<std::ops::Range<usize>>) -> Vec<f32> {
        frames.map(|index| speed.process(if gap.as_ref().is_some_and(|gap| gap.contains(&index)) { [0.0; 2] } else { tone(index) })[0]).collect()
    }

    #[test]
    fn off_is_untouched() {
        let mut speed = Speed::new(RATE);
        for index in 0..1_000 {
            assert_eq!(speed.process(tone(index)), tone(index));
        }
    }

    #[test]
    fn a_webkit_gap_is_covered_by_the_reserve() {
        let mut speed = Speed::new(RATE);
        // Réserve entière, comme après une minute de lecture : elle se remplit ici plus vite qu'elle n'est lue.
        speed.configure(true, 0.5, 1.0, true);
        run(&mut speed, 0..72_000, None);
        assert!(speed.level() >= speed.frames(RESERVE_SECONDS));
        speed.configure(true, 1.0, 1.0, true);
        speed.configure(true, 1.5, 1.5, true);
        // 300 ms de silence pendant que WebKit change de vitesse : la sortie ne doit jamais se taire.
        let out = run(&mut speed, 48_000..120_000, Some(48_000..62_400));
        let longest = out.split(|sample| sample.abs() > 1e-4).map(<[f32]>::len).max().unwrap_or(0);
        assert!(longest < 200, "silence de {longest} trames");
        assert_eq!(speed.source, 1.5);
    }

    #[test]
    fn playback_resumes_without_waiting_for_the_whole_reserve() {
        let mut speed = Speed::new(RATE);
        speed.configure(true, 1.2, 1.2, true);
        let out = run(&mut speed, 0..24_000, None);
        let first = out.iter().position(|sample| sample.abs() > 1e-4).unwrap_or(out.len());
        assert!(first < speed.frames(START_SECONDS + 0.02) as usize, "son après {first} trames");
    }

    #[test]
    fn the_reserve_stays_bounded() {
        let mut speed = Speed::new(RATE);
        speed.configure(true, 0.5, 1.0, true);
        run(&mut speed, 0..(RATE as usize * 6), None);
        assert!(speed.level() < speed.frames(RESERVE_SECONDS + EXCESS_SECONDS + 0.1));
    }

    #[test]
    fn pause_empties_the_reserve() {
        let mut speed = Speed::new(RATE);
        speed.configure(true, 1.0, 1.0, true);
        run(&mut speed, 0..48_000, None);
        speed.configure(true, 1.0, 1.0, false);
        let out = run(&mut speed, 0..6_000, Some(0..6_000));
        assert!(out[3_000..].iter().all(|sample| *sample == 0.0));
        assert!(speed.is_empty());
    }

    #[test]
    fn a_new_track_drops_what_was_left_of_the_old_one() {
        let mut speed = Speed::new(RATE);
        speed.configure(true, 0.9, 1.0, true);
        run(&mut speed, 0..240_000, None);
        speed.expect_cut();
        let out = run(&mut speed, 240_000..264_000, Some(240_000..264_000));
        assert!(out[1_000..].iter().all(|sample| *sample == 0.0));
        let resumed = run(&mut speed, 264_000..288_000, None);
        assert!(resumed.iter().position(|sample| sample.abs() > 1e-4).is_some_and(|first| first < 6_000));
    }

    /// Curseur monté de 1,0 à 1,5 en une seconde, quelques secondes après le début d'un titre ; WebKit suit à la fin
    /// et se tait 250 ms. Rend le plus long silence entendu, en secondes.
    fn longest_silence_after_a_drag(gap_seconds: f32) -> f32 {
        let mut speed = Speed::new(RATE);
        speed.configure(true, 1.0, 1.0, true);
        let mut out = run(&mut speed, 0..240_000, None).split_off(24_000);
        for step in 0..20 {
            speed.configure(true, 1.0 + 0.025 * (step + 1) as f32, 1.0, true);
            let start = 240_000 + step * 2_400;
            out.extend(run(&mut speed, start..start + 2_400, None));
        }
        out.extend(run(&mut speed, 288_000..300_000, None));
        speed.configure(true, 1.5, 1.5, true);
        let gap = 300_000..300_000 + (gap_seconds * RATE) as usize;
        out.extend(run(&mut speed, 300_000..480_000, Some(gap)));
        out.split(|sample| sample.abs() > 1e-4).map(<[f32]>::len).max().unwrap_or(0) as f32 / RATE
    }

    #[test]
    fn the_end_of_a_drag_never_adds_to_the_player_gap() {
        let silence = longest_silence_after_a_drag(0.25);
        assert!(silence < 0.35, "silence de {silence} s");
    }
}
