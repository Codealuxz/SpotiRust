//! Trackpad offert aux plugins : jouer une vibration, ou suivre en continu les notes que leur effet entend dans la musique.
//! D'après l'idée de « nospeaker » (Cody Collier, licence MIT) : commandé assez vite, le moteur du trackpad devient un haut-parleur.

use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use crate::haptic::{self, Tone};
use crate::plugins;

const TONES_LIMIT: usize = 4;
const HZ: std::ops::RangeInclusive<f32> = 40.0..=4_000.0;
const MS_MAX: f32 = 1_000.0;
/// Une note tenue se joue d'un seul trait, et n'est relancée que si la musique change : chaque raccord peut grésiller,
/// car l'envoi au moteur prend parfois plusieurs millisecondes.
const SEGMENT_SECONDS: f32 = 0.24;
const SEGMENT_MIN: f32 = 0.014;
/// Durée sur laquelle la seconde note est ajustée pour tomber juste avec la première.
const FIT_SECONDS: f32 = 0.056;
/// Changements assez grands pour relancer la note : hauteur, partage entre les deux notes, force.
const SAME_NOTE: f32 = 0.012;
const SAME_SHARE: f32 = 0.12;
const SAME_LEVEL: f32 = 0.2;
const WATCH: Duration = Duration::from_millis(5);
/// Si le morceau suivant tarde, celui-ci continue sur sa lancée au lieu de laisser un trou.
const OVERLAP_MS: f32 = 8.0;
/// Fin de l'attente faite sans dormir : le réveil du système est en retard d'une fraction de milliseconde, soit une demi-onde.
const SPIN: Duration = Duration::from_micros(700);
const IDLE: Duration = Duration::from_millis(12);
/// Au-delà, l'effet n'a plus rien mesuré : la musique est en pause.
const STALE: Duration = Duration::from_millis(150);

/// Numéro du suivi en cours, 0 si aucun : un nouveau suivi arrête le précédent.
static FOLLOWING: AtomicU64 = AtomicU64::new(0);
static NEXT: AtomicU64 = AtomicU64::new(1);

pub fn following() -> bool {
    FOLLOWING.load(Ordering::Relaxed) != 0
}

fn bounded(value: f32, min: f32, max: f32) -> f32 {
    if value.is_finite() { value.clamp(min, max) } else { min }
}

/// Notes jouées ensemble : ramenées aux limites du moteur, sans jamais dépasser sa force normale.
fn chord(tones: &[[f32; 2]], ms: f32) -> Vec<Tone> {
    let kept: Vec<(f32, f32)> = tones.iter().take(TONES_LIMIT).map(|[hz, amp]| (bounded(*hz, *HZ.start(), *HZ.end()), bounded(*amp, 0.0, 1.0))).filter(|(_, amp)| *amp > 0.0).collect();
    let sum: f32 = kept.iter().map(|(_, amp)| amp).sum::<f32>().max(1.0);
    kept.into_iter().map(|(hz, amp)| Tone { hz, amp: amp / sum, ms, delay: 0.0 }).collect()
}

pub fn play(tones: &[[f32; 2]], ms: f32, level: f32) -> bool {
    haptic::play_tones(&chord(tones, bounded(ms, 1.0, MS_MAX)), bounded(level, 0.0, 1.0))
}

/// Joue sur le trackpad ce que publie l'effet du plugin : sorties `hz1`, `amp1`, `hz2`, `amp2`, `level` et `tick`.
pub fn follow(plugin: Option<String>) -> bool {
    let Some(plugin) = plugin else {
        FOLLOWING.store(0, Ordering::Relaxed);
        return false;
    };
    if !haptic::available() || plugins::voice(&plugin).is_none() {
        return false;
    }
    let turn = NEXT.fetch_add(1, Ordering::Relaxed);
    FOLLOWING.store(turn, Ordering::Relaxed);
    let started = thread::Builder::new().name("trackpad".into()).spawn(move || run(&plugin, turn));
    if let Err(error) = started {
        eprintln!("[trackpad] {error}");
        FOLLOWING.store(0, Ordering::Relaxed);
        return false;
    }
    true
}

/// Morceau à jouer pour deux notes : un nombre entier d'ondes de chacune, sinon le raccord claque à chaque morceau.
/// La première note reste juste ; la seconde est décalée au plus d'une fraction d'onde sur la durée du morceau.
fn segment(tones: [[f32; 2]; 2], longest: f32) -> ([[f32; 2]; 2], f32) {
    let main = bounded(tones[0][0], *HZ.start(), *HZ.end());
    let second = bounded(tones[1][0], *HZ.start(), *HZ.end());
    let most = (longest * main).floor().max(1.0);
    let least = (0.7 * longest * main).ceil().clamp(1.0, most);
    let mut best = (most, f32::MAX);
    let mut waves = most;
    while waves >= least && tones[1][1] > 0.0 {
        let inside = second * waves / main;
        let error = (inside - inside.round()).abs();
        if error + 0.01 < best.1 {
            best = (waves, error);
        }
        waves -= 1.0;
    }
    let seconds = best.0 / main;
    let fitted = (second * seconds).round().max(1.0) / seconds;
    ([[main, tones[0][1]], [fitted, tones[1][1]]], seconds)
}

fn wait_until(due: Instant) {
    let left = due.saturating_duration_since(Instant::now());
    if left > SPIN {
        thread::sleep(left - SPIN);
    }
    while Instant::now() < due {
        std::hint::spin_loop();
    }
}

/// Le son se joue à l'instant près : ce fil prend la priorité temps réel des moteurs audio, sinon un Mac chargé
/// le réveille avec plusieurs millisecondes de retard. Sans elle, il joue quand même, un peu moins net.
#[cfg(target_os = "macos")]
#[allow(deprecated)] // libc renvoie vers la crate mach2 ; une dépendance de plus pour trois appels n'en vaut pas la peine.
fn hurry() {
    const PERIOD_NS: u64 = 5_000_000;
    const WORK_NS: u64 = 1_000_000;
    unsafe {
        let mut base = libc::mach_timebase_info { numer: 0, denom: 0 };
        if libc::mach_timebase_info(&raw mut base) != 0 || base.numer == 0 {
            return;
        }
        let ticks = |ns: u64| (ns * u64::from(base.denom) / u64::from(base.numer)) as u32;
        let mut policy = libc::thread_time_constraint_policy { period: ticks(PERIOD_NS), computation: ticks(WORK_NS), constraint: ticks(PERIOD_NS), preemptible: 1 };
        let thread = libc::pthread_mach_thread_np(libc::pthread_self());
        let result = libc::thread_policy_set(thread, libc::THREAD_TIME_CONSTRAINT_POLICY as _, (&raw mut policy).cast(), libc::THREAD_TIME_CONSTRAINT_POLICY_COUNT);
        if result != 0 {
            eprintln!("[trackpad] priorité audio refusée ({result})");
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn hurry() {}

/// Ce qui sonne sur le trackpad en ce moment.
struct Sounding {
    tones: [[f32; 2]; 2],
    level: f32,
    /// Durée après laquelle les deux notes retombent ensemble sur un début d'onde.
    period: f32,
    started: Instant,
}

impl Sounding {
    fn matches(&self, tones: &[[f32; 2]; 2], level: f32) -> bool {
        (level - self.level).abs() <= SAME_LEVEL * self.level.max(0.05)
            && self.tones.iter().zip(tones).all(|(old, new)| (new[1] - old[1]).abs() <= SAME_SHARE && (new[1] < 0.05 || (new[0] - old[0]).abs() <= SAME_NOTE * old[0]))
    }

    /// Prochain début d'onde assez lointain pour avoir le temps de préparer la suite.
    fn next_join(&self) -> Instant {
        let played = self.started.elapsed().as_secs_f32() + 0.001;
        let wave = 1.0 / self.tones[0][0].max(1.0);
        self.started + Duration::from_secs_f32((played / wave).ceil() * wave)
    }

    fn end(&self) -> Instant {
        let turns = (SEGMENT_SECONDS / self.period).round().max(1.0);
        self.started + Duration::from_secs_f32(turns * self.period)
    }
}

fn run(plugin: &str, turn: u64) {
    hurry();
    let mut last_tick = f32::NAN;
    let mut moved = Instant::now();
    let mut sounding: Option<Sounding> = None;
    while FOLLOWING.load(Ordering::Relaxed) == turn {
        // Plugin coupé ou retiré : le trackpad se tait avec lui.
        let Some(voice) = plugins::voice(plugin) else {
            let _ = FOLLOWING.compare_exchange(turn, 0, Ordering::Relaxed, Ordering::Relaxed);
            break;
        };
        let now = Instant::now();
        if voice.tick != last_tick {
            last_tick = voice.tick;
            moved = now;
        }
        let level = bounded(voice.level, 0.0, 1.0);
        if level < 0.01 || now.duration_since(moved) > STALE {
            if sounding.take().is_some() {
                hush();
            }
            thread::sleep(IDLE);
            continue;
        }
        let join = match &sounding {
            Some(current) if current.end() <= now + WATCH => current.end(),
            Some(current) if current.matches(&voice.tones, level) || current.started.elapsed().as_secs_f32() < SEGMENT_MIN => {
                thread::sleep(WATCH);
                continue;
            }
            Some(current) => current.next_join(),
            None => now,
        };
        let (tones, period) = segment(voice.tones, FIT_SECONDS);
        let Some(prepared) = haptic::Prepared::new(&chord(&tones, SEGMENT_SECONDS * 1000.0 + FIT_SECONDS * 500.0 + OVERLAP_MS)) else {
            thread::sleep(IDLE);
            continue;
        };
        wait_until(join);
        let started = Instant::now();
        prepared.play(level);
        // Comparée à ce que l'effet demande, pas à la note ajustée : sinon l'ajustement passerait pour un changement.
        sounding = Some(Sounding { tones: voice.tones, level, period, started });
    }
    if sounding.is_some() {
        hush();
    }
}

/// Une vibration remplace la précédente : une onde presque muette coupe la note en cours.
fn hush() {
    haptic::play_tones(&[Tone { hz: 1_000.0, amp: 0.01, ms: 1.0, delay: 0.0 }], 0.01);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chords_stay_within_the_motor() {
        let tones = chord(&[[440.0, 1.0], [880.0, 1.0], [f32::NAN, f32::NAN], [99_999.0, 0.5], [500.0, 1.0]], 20.0);
        assert!(tones.iter().map(|tone| tone.amp).sum::<f32>() <= 1.0001);
        assert!(tones.iter().all(|tone| HZ.contains(&tone.hz)));
        assert!(tones.len() <= TONES_LIMIT);
        assert!(chord(&[], 20.0).is_empty());
    }

    #[test]
    fn segments_join_without_a_click() {
        for main in [441.3, 523.25, 659.3, 987.8, 1_318.5] {
            for second in [147.0, 333.3, 784.0, 1_174.7] {
                for longest in [SEGMENT_MIN, FIT_SECONDS] {
                    let (tones, seconds) = segment([[main, 0.7], [second, 0.3]], longest);
                    for [hz, _] in tones {
                        let waves = hz * seconds;
                        assert!((waves - waves.round()).abs() < 1e-2, "{hz} Hz : {waves} ondes");
                    }
                    assert!((tones[0][0] - main).abs() < 0.01 && seconds <= longest + 1e-6);
                    if longest == FIT_SECONDS {
                        assert!((tones[1][0] / second - 1.0).abs() < 0.015, "{second} devenu {}", tones[1][0]);
                    }
                }
            }
        }
    }

    #[test]
    fn a_held_note_is_not_restarted() {
        let current = Sounding { tones: [[880.0, 0.7], [1_318.5, 0.3]], level: 0.6, period: 0.05, started: Instant::now() };
        assert!(current.matches(&[[884.0, 0.7], [1_322.0, 0.3]], 0.66));
        assert!(!current.matches(&[[932.0, 0.7], [1_318.5, 0.3]], 0.6));
        assert!(!current.matches(&[[880.0, 0.7], [1_318.5, 0.3]], 0.3));
        assert!(!current.matches(&[[880.0, 1.0], [880.0, 0.0]], 0.6));
        let held = current.end() - current.started;
        assert!((0.2..0.28).contains(&held.as_secs_f32()));
    }

    /// Joue une vraie note et mesure le temps d'envoi au moteur : à lancer à la main (`cargo test -- --ignored`).
    #[test]
    #[ignore]
    fn motor_takes_notes_on_time() {
        hurry();
        let mut start = Vec::new();
        let mut sent = Vec::new();
        let mut due = Instant::now();
        for _ in 0..40 {
            let (tones, seconds) = segment([[880.0, 0.7], [1_318.5, 0.3]], FIT_SECONDS);
            let prepared = haptic::Prepared::new(&chord(&tones, seconds * 1000.0 + OVERLAP_MS)).expect("moteur absent");
            wait_until(due);
            start.push(due.elapsed().as_micros());
            let at = Instant::now();
            assert!(prepared.play(0.4));
            sent.push(at.elapsed().as_micros());
            due += Duration::from_secs_f32(seconds);
        }
        start.sort_unstable();
        sent.sort_unstable();
        println!("retard au départ : {} µs (médiane), {} (9 sur 10) ; envoi : {} µs (médiane), {} (9 sur 10), {} au pire", start[20], start[36], sent[20], sent[36], sent[39]);
        assert!(start[20] < 200);
    }
}
