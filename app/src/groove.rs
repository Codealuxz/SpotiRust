//! Musique tactile : traduit le son joué en coups et en vibrations dont la force, la hauteur et la durée suivent la musique.

use std::time::{Duration, Instant};

use audiofx::METER_BANDS;

use crate::haptic::{Haptic, Tone};

const HISTORY: usize = 4;
/// Force de référence d'une bande : sa crête récente, oubliée en quelques secondes. Un titre calme ou peu fort garde
/// ainsi ses nuances, et un passage doux vibre moins que le refrain qui l'entoure.
const REFERENCE_MEMORY: f32 = 7.0;
const RISE_RATE: f32 = 0.03;
/// Une attaque s'étale sur deux relevés : le coup part au suivant, avec sa force complète.
const CONFIRM: Duration = Duration::from_millis(8);
const HOLD_EVERY: Duration = Duration::from_millis(40);
const HOLD_MS: f32 = 56.0;
const HOLD_START: f32 = 0.3;
const HOLD_POWER: f32 = 0.5;
/// Une note tenue s'efface peu à peu, comme sous la main d'un musicien : elle ne doit pas engourdir.
const FATIGUE_SECONDS: f32 = 3.0;
const FATIGUE_REST_SECONDS: f32 = 0.6;
const FATIGUE_SHARE: f32 = 0.75;
/// Sans batterie depuis ce temps, la voix et les instruments portent une vibration légère.
const CALM_AFTER: Duration = Duration::from_millis(1400);
const CALM_SHARE: f32 = 0.55;
const SILENCE: f32 = 0.004;

#[derive(Clone, Copy)]
struct Rule {
    gap: Duration,
    floor: f32,
    /// Part de la crête récente que l'attaque doit franchir.
    share: f32,
    over_average: f32,
}

const KICK: Rule = Rule { gap: Duration::from_millis(130), floor: 0.02, share: 0.2, over_average: 2.2 };
// Les médiums portent aussi la voix : la caisse claire doit vraiment ressortir pour compter.
const SNARE: Rule = Rule { gap: Duration::from_millis(120), floor: 0.02, share: 0.32, over_average: 2.6 };
const HAT: Rule = Rule { gap: Duration::from_millis(75), floor: 0.008, share: 0.22, over_average: 2.0 };

/// Suit une bande de fréquences et repère ses attaques.
struct Band {
    rule: Rule,
    reference: f32,
    history: [f32; HISTORY],
    average_rise: f32,
    pending: Option<(Instant, f32)>,
    last: Option<Instant>,
}

impl Band {
    fn new(rule: Rule) -> Self {
        Self { rule, reference: rule.floor * 2.0, history: [0.0; HISTORY], average_rise: 0.0, pending: None, last: None }
    }

    /// Niveau ramené à la crête récente de la bande.
    fn relative(&self, level: f32) -> f32 {
        if level < SILENCE { 0.0 } else { (level / self.reference).min(1.0) }
    }

    /// Rend la force du coup, de 0 à 1.
    fn feed(&mut self, level: f32, now: Instant, elapsed: f32) -> Option<f32> {
        let rule = self.rule;
        self.reference = level.max(self.reference * (-elapsed / REFERENCE_MEMORY).exp()).max(rule.floor * 2.0);
        let rise = level - self.history.iter().copied().fold(f32::INFINITY, f32::min);
        let threshold = (self.reference * rule.share).max(self.average_rise * rule.over_average);
        self.average_rise += (rise.max(0.0) - self.average_rise) * RISE_RATE;
        self.history.rotate_left(1);
        self.history[HISTORY - 1] = level;

        if let Some((since, strongest)) = self.pending {
            let strongest = strongest.max(rise);
            self.pending = Some((since, strongest));
            if now.duration_since(since) < CONFIRM {
                return None;
            }
            self.pending = None;
            return Some((strongest / self.reference).clamp(0.0, 1.0));
        }
        let rested = self.last.is_none_or(|last| now.duration_since(last) >= rule.gap);
        if rested && level > rule.floor && rise > threshold {
            self.last = Some(now);
            self.pending = Some((now, rise));
        }
        None
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Pulse {
    Kick(f32),
    Snare(f32),
    Hat(f32),
    /// Vibration continue : force et hauteur.
    Hold(f32, f32),
}

impl Pulse {
    /// Un coup grave descend et s'éteint, une caisse claire claque, un charleston effleure. `power` est l'intensité réglée.
    pub fn tones(self, power: f32) -> (Vec<Tone>, f32) {
        let tone = |hz: f32, amp: f32, ms: f32, delay: f32| Tone { hz, amp, ms, delay };
        let (tones, level) = match self {
            Self::Kick(force) => (vec![tone(175.0, 1.0, 14.0, 0.0), tone(78.0 - 12.0 * force, 0.85, 24.0 + 34.0 * force, 14.0)], 0.3 + 0.7 * force),
            Self::Snare(force) => (vec![tone(235.0, 0.6, 14.0 + 14.0 * force, 0.0), tone(370.0, 0.4, 10.0 + 8.0 * force, 0.0)], 0.2 + 0.6 * force),
            Self::Hat(force) => (vec![tone(430.0, 1.0, 7.0, 0.0)], 0.08 + 0.32 * force),
            Self::Hold(force, hz) => (vec![tone(hz, 1.0, HOLD_MS, 0.0)], force * HOLD_POWER),
        };
        (tones, (level * power).clamp(0.0, 1.0))
    }

    /// Secousse standard la plus proche, quand le moteur n'accepte pas de vibration sur mesure.
    pub fn nearest(self) -> Option<Haptic> {
        match self {
            Self::Kick(force) if force > 0.65 => Some(Haptic::Strong),
            Self::Kick(_) => Some(Haptic::Medium),
            Self::Snare(force) if force > 0.4 => Some(Haptic::Medium),
            Self::Snare(_) | Self::Hat(_) => Some(Haptic::Light),
            Self::Hold(..) => None,
        }
    }

    fn length(self) -> Duration {
        let end = self.tones(1.0).0.iter().map(|tone| tone.delay + tone.ms).fold(0.0, f32::max);
        Duration::from_secs_f32(end / 1000.0)
    }
}

pub struct Groove {
    bands: [Band; METER_BANDS],
    fed: Option<Instant>,
    busy_until: Option<Instant>,
    held_at: Option<Instant>,
    hit_at: Option<Instant>,
    fatigue: f32,
}

impl Groove {
    pub fn new() -> Self {
        Self { bands: [Band::new(KICK), Band::new(SNARE), Band::new(HAT)], fed: None, busy_until: None, held_at: None, hit_at: None, fatigue: 0.0 }
    }

    pub fn feed(&mut self, levels: [f32; METER_BANDS], now: Instant, full: bool) -> Option<Pulse> {
        let elapsed = self.fed.map_or(0.01, |fed| now.duration_since(fed).as_secs_f32().min(0.2));
        self.fed = Some(now);
        let [low, mid, high] = levels;
        let kick = self.bands[0].feed(low, now, elapsed);
        let snare = self.bands[1].feed(mid, now, elapsed);
        let hat = self.bands[2].feed(high, now, elapsed);
        let hit = match (kick, snare, hat) {
            // Grosse caisse et caisse claire ensemble : un seul coup, plus appuyé.
            (Some(kick), snare, _) => Some(Pulse::Kick((kick + 0.25 * snare.unwrap_or(0.0)).min(1.0))),
            (None, Some(snare), _) if full => Some(Pulse::Snare(snare)),
            (None, None, Some(hat)) if full => Some(Pulse::Hat(hat)),
            _ => None,
        };
        if let Some(hit) = hit {
            // Le moteur ne joue qu'une vibration à la fois : un charleston ne doit pas couper une grosse caisse.
            if matches!(hit, Pulse::Hat(_)) && self.busy_until.is_some_and(|until| now < until) {
                return None;
            }
            if !matches!(hit, Pulse::Hat(_)) {
                self.hit_at = Some(now);
            }
            self.busy_until = Some(now + hit.length());
            return Some(hit);
        }
        if full { self.hold(low, mid, now, elapsed) } else { None }
    }

    fn hold(&mut self, low: f32, mid: f32, now: Instant, elapsed: f32) -> Option<Pulse> {
        let bass = self.bands[0].relative(low);
        let voice = self.bands[1].relative(mid);
        let calm = self.hit_at.is_none_or(|at| now.duration_since(at) > CALM_AFTER);
        let body = if calm { bass.max(voice * CALM_SHARE) } else { bass };
        let force = ((body - HOLD_START) / (1.0 - HOLD_START)).max(0.0);
        let (target, seconds) = if force > 0.0 { (1.0, FATIGUE_SECONDS) } else { (0.0, FATIGUE_REST_SECONDS) };
        self.fatigue += (target - self.fatigue) * (1.0 - (-elapsed / seconds).exp());
        let force = force * (1.0 - FATIGUE_SHARE * self.fatigue);
        let due = self.held_at.is_none_or(|at| now.duration_since(at) >= HOLD_EVERY);
        if force < 0.05 || !due || self.busy_until.is_some_and(|until| now < until) {
            return None;
        }
        self.held_at = Some(now);
        Some(Pulse::Hold(force, 85.0 + 70.0 * voice))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TICK: Duration = Duration::from_millis(10);

    fn play(ticks: u32, full: bool, levels: impl Fn(u32) -> [f32; 3]) -> Vec<(u32, Pulse)> {
        let start = Instant::now();
        let mut groove = Groove::new();
        (0..ticks).filter_map(|tick| groove.feed(levels(tick), start + TICK * tick, full).map(|pulse| (tick, pulse))).collect()
    }

    fn hit(tick: u32, every: u32, force: f32) -> f32 {
        force * (-((tick % every) as f32) / 12.0).exp()
    }

    /// Grosse caisse à 120 BPM pendant 10 s : un coup chacune, jamais deux.
    #[test]
    fn kicks_are_counted_once() {
        let kicks = play(1000, false, |tick| [0.05 + hit(tick, 50, 0.6), 0.0, 0.0]).len();
        assert!((19..=20).contains(&kicks), "{kicks} coups");
    }

    /// Le même rythme dix fois moins fort donne les mêmes coups, aussi appuyés.
    #[test]
    fn quiet_songs_keep_their_beat() {
        let mean = |gain: f32| {
            let hits = play(1000, false, |tick| [gain * (0.05 + hit(tick, 50, 0.6)), 0.0, 0.0]);
            let sum: f32 = hits.iter().map(|(_, pulse)| if let Pulse::Kick(force) = pulse { *force } else { 0.0 }).sum();
            (hits.len(), sum / hits.len() as f32)
        };
        let (loud, quiet) = (mean(1.0), mean(0.1));
        assert_eq!(loud.0, quiet.0);
        assert!((loud.1 - quiet.1).abs() < 0.05, "{loud:?} contre {quiet:?}");
    }

    /// Un coup sur deux moins fort se sent moins fort.
    #[test]
    fn force_follows_the_hit() {
        let hits = play(1000, false, |tick| [hit(tick, 50, if (tick / 50) % 2 == 0 { 0.6 } else { 0.25 }), 0.0, 0.0]);
        let force = |pulse: &Pulse| if let Pulse::Kick(force) = pulse { *force } else { 0.0 };
        let (strong, soft): (Vec<_>, Vec<_>) = hits.iter().skip(2).partition(|(tick, _)| (tick / 50) % 2 == 0);
        let lowest = strong.iter().map(|(_, pulse)| force(pulse)).fold(1.0, f32::min);
        let highest = soft.iter().map(|(_, pulse)| force(pulse)).fold(0.0, f32::max);
        assert!(!soft.is_empty() && lowest > highest + 0.25, "{lowest} contre {highest}");
        assert!(Pulse::Kick(lowest).tones(1.0).1 > Pulse::Kick(highest).tones(1.0).1);
    }

    /// Un grave tenu vibre en continu puis s'efface, et seulement en mode complet.
    #[test]
    fn held_bass_fades() {
        let holds: Vec<f32> = play(600, true, |_| [0.5, 0.0, 0.0]).iter().filter_map(|(_, pulse)| if let Pulse::Hold(force, _) = pulse { Some(*force) } else { None }).collect();
        assert!(holds.len() > 100, "{} vibrations", holds.len());
        assert!(holds[holds.len() - 1] < holds[2] * 0.5, "{} puis {}", holds[2], holds[holds.len() - 1]);
        assert!(play(600, false, |_| [0.5, 0.0, 0.0]).len() <= 1);
    }

    #[test]
    fn silence_stays_still() {
        assert!(play(500, true, |_| [0.0; 3]).is_empty());
        assert!(play(500, true, |_| [0.002; 3]).is_empty());
    }

    /// Le moteur n'est jamais poussé au-delà de sa force normale, même à l'intensité maximale.
    #[test]
    fn never_past_full_strength() {
        for pulse in [Pulse::Kick(1.0), Pulse::Snare(1.0), Pulse::Hat(1.0), Pulse::Hold(1.0, 150.0)] {
            let (tones, level) = pulse.tones(3.0);
            assert!(level <= 1.0);
            let together: f32 = tones.iter().filter(|tone| tone.delay == 0.0).map(|tone| tone.amp).sum();
            assert!(together <= 1.0);
        }
    }
}
