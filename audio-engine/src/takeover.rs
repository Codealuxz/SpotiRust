//! Windows : reprise du son de l'app par le moteur, et choix de la sortie où il le rejoue.
//! Rien ici ne touche au système : `win` lit les niveaux, applique les volumes et suit ces décisions.

use std::time::{Duration, Instant};

/// Volume laissé au son d'origine : inaudible (−60 dB), mais assez haut pour être remonté sans bruit si la capture le subit.
pub(crate) const ATTENUATION: f32 = 0.001;
/// À ce niveau, un bref extrait suffit de référence pour la mesure.
const LOUD_FLOOR: f32 = 0.02;
const LOUD_LISTEN: Duration = Duration::from_millis(60);
/// Le volume du lecteur est appliqué avant la capture, sur une courbe cubique : curseur à 25 %, la musique arrive déjà
/// sous `LOUD_FLOOR`. Un son faible sert donc aussi de référence, mais écouté plus longtemps : une intro presque muette
/// juste avant la musique fausserait la mesure.
const QUIET_FLOOR: f32 = 1e-6;
const QUIET_LISTEN: Duration = Duration::from_millis(1_500);
const SETTLE: Duration = Duration::from_millis(200);
const MEASURE: Duration = Duration::from_millis(120);
/// Un signal réellement atténué puis remonté ne dépasse pas la pleine échelle : au-delà, la mesure s'est trompée.
const COMPENSATED_PEAK_LIMIT: f32 = 4.0;
/// Son attendu après la mesure, en part de la référence, pour la tenir pour confirmée malgré un passage plus calme.
const CONFIRM_MARGIN: f32 = 0.03;
const CONFIRM: Duration = Duration::from_millis(200);
/// Volume de l'app à zéro et plus rien de capté pendant ce temps : la capture suivait le volume, ou l'app s'est tue.
const SILENT_LIMIT: Duration = Duration::from_secs(1);
/// Mesures ratées d'affilée avant de laisser le son d'origine : chacune coupe la musique un instant.
const FAILED_PROBES_LIMIT: u32 = 3;

/// Où en est la reprise du son de l'app par le moteur.
enum Stage {
    /// L'app joue son son normal ; le moteur écoute sans rien émettre.
    Dry { heard_since: Option<Instant>, loud_since: Option<Instant>, level: f32 },
    /// Le volume de l'app vient d'être baissé : on mesure si la capture a suivi.
    Probing { reference: f32, since: Instant, after: f32 },
    /// Le moteur joue le son traité. `follows_volume` : la capture subit le volume de l'app, `gain` le compense.
    Live { gain: f32, follows_volume: bool, reference: f32, since: Instant, heard_since: Option<Instant>, confirmed: bool },
}

const LISTENING: Stage = Stage::Dry { heard_since: None, loud_since: None, level: 0.0 };

pub(crate) struct Takeover {
    stage: Stage,
    failed_probes: u32,
}

impl Takeover {
    pub(crate) fn new() -> Self {
        Self { stage: LISTENING, failed_probes: 0 }
    }

    /// Gain à appliquer au son capté, ou `None` tant que l'app joue elle-même son son.
    pub(crate) fn gain(&self) -> Option<f32> {
        match self.stage {
            Stage::Live { gain, .. } => Some(gain),
            _ => None,
        }
    }

    /// Volume à donner à l'app dans le mélangeur, `original` étant celui choisi par l'utilisateur.
    pub(crate) fn app_volume(&self, original: f32) -> f32 {
        match self.stage {
            Stage::Dry { .. } => original,
            Stage::Probing { .. } | Stage::Live { follows_volume: true, .. } => ATTENUATION,
            // La capture ignore le volume de l'app : le son d'origine peut être coupé tout à fait.
            Stage::Live { follows_volume: false, .. } => 0.0,
        }
    }

    /// Pour le journal : dit si les effets s'entendent vraiment.
    #[cfg(windows)]
    pub(crate) fn describe(&self) -> &'static str {
        match self.stage {
            Stage::Dry { .. } => "son d'origine, sans effets",
            Stage::Probing { .. } => "mesure de la capture",
            Stage::Live { follows_volume: true, .. } => "son traité (capture après le volume de l'app)",
            Stage::Live { follows_volume: false, .. } => "son traité (capture avant le volume de l'app)",
        }
    }

    /// Avance selon la crête captée dans ce bloc. Renvoie `true` si le volume de l'app est à remettre à jour.
    pub(crate) fn hear(&mut self, peak: f32, original: f32, now: Instant) -> bool {
        // Entre « la capture suit » (niveau × ATTENUATION / original) et « elle ignore » (niveau inchangé) : le milieu, en dB.
        let attenuated = (ATTENUATION / original).sqrt().min(1.0);
        let next = match &mut self.stage {
            Stage::Dry { heard_since, loud_since, level } => {
                if peak < QUIET_FLOOR || self.failed_probes >= FAILED_PROBES_LIMIT {
                    (*heard_since, *loud_since, *level) = (None, None, 0.0);
                    return false;
                }
                *level = level.max(peak);
                let heard = now.duration_since(*heard_since.get_or_insert(now));
                let loud = if peak < LOUD_FLOOR {
                    *loud_since = None;
                    Duration::ZERO
                } else {
                    now.duration_since(*loud_since.get_or_insert(now))
                };
                if loud < LOUD_LISTEN && heard < QUIET_LISTEN {
                    return false;
                }
                Stage::Probing { reference: *level, since: now, after: 0.0 }
            }
            Stage::Probing { reference, since, after } => {
                let elapsed = now.duration_since(*since);
                if elapsed < SETTLE {
                    return false;
                }
                *after = after.max(peak);
                if elapsed < SETTLE + MEASURE {
                    return false;
                }
                live(original, *after < *reference * attenuated, *reference, now)
            }
            Stage::Live { gain, follows_volume: true, reference, heard_since, confirmed, .. } => {
                // Un silence pendant la mesure a pu faire croire à une capture atténuée : ce niveau prouve le contraire.
                // À bas volume, la pleine échelle n'est jamais atteinte : jusqu'à confirmation, la référence sert de limite.
                if peak * *gain > COMPENSATED_PEAK_LIMIT || (!*confirmed && peak >= *reference * attenuated) {
                    live(original, false, *reference, now)
                } else {
                    if !*confirmed && peak * *gain >= *reference * CONFIRM_MARGIN {
                        *confirmed = now.duration_since(*heard_since.get_or_insert(now)) >= CONFIRM;
                        if *confirmed {
                            self.failed_probes = 0;
                        }
                    }
                    return false;
                }
            }
            Stage::Live { follows_volume: false, reference, since, heard_since, confirmed, .. } => {
                if *confirmed || now.duration_since(*since) < SETTLE {
                    return false;
                }
                // Du son capté alors que l'app est à zéro : la capture ignore bien son volume.
                if peak >= *reference * CONFIRM_MARGIN {
                    *confirmed = true;
                    self.failed_probes = 0;
                    return false;
                }
                if peak > *reference * ATTENUATION {
                    *heard_since = Some(now);
                }
                if now.duration_since(heard_since.unwrap_or(*since)) < SILENT_LIMIT {
                    return false;
                }
                // Mesure faussée : sans ce retour, l'app resterait muette pour de bon.
                self.failed_probes += 1;
                LISTENING
            }
        };
        self.stage = next;
        true
    }
}

fn live(original: f32, follows_volume: bool, reference: f32, now: Instant) -> Stage {
    let gain = if follows_volume { original / ATTENUATION } else { original };
    Stage::Live { gain, follows_volume, reference, since: now, heard_since: None, confirmed: false }
}

/// Ce que Windows dit d'une sortie, vue depuis l'app. L'ordre des champs est celui des priorités.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Output {
    /// Du son de l'app y sort en ce moment.
    pub(crate) audible: bool,
    /// Un flux de l'app y est en cours de lecture.
    pub(crate) active: bool,
    /// Le moteur y joue déjà.
    pub(crate) current: bool,
    pub(crate) default: bool,
}

/// Sortie où l'app joue vraiment. `None` : elle ne joue nulle part, la sortie par défaut convient. Une session
/// simplement restée ouverte ne compte pas : après un passage par VoiceMeeter, elle désigne l'ancienne sortie.
pub(crate) fn playing_output(outputs: &[Output]) -> Option<usize> {
    // À égalité, la première : l'ordre de Windows ne change pas d'un relevé à l'autre.
    (0..outputs.len()).rev().filter(|index| outputs[*index].active).max_by_key(|index| outputs[*index])
}

#[cfg(test)]
mod tests {
    use super::*;

    const BLOCK_MS: u64 = 10;
    const MUSIC_PEAK: f32 = 0.8;

    /// App et mélangeur simulés : la capture est prise avant ou après le volume de l'app.
    struct App {
        takeover: Takeover,
        follows: bool,
        original: f32,
        volume: f32,
        now: Instant,
    }

    impl App {
        fn new(follows: bool, original: f32) -> Self {
            Self { takeover: Takeover::new(), follows, original, volume: original, now: Instant::now() }
        }

        /// Joue `milliseconds` de son à la crête `program` ; renvoie les crêtes entendues, son d'origine et moteur réunis.
        fn play(&mut self, program: f32, milliseconds: u64) -> Vec<f32> {
            (0..milliseconds / BLOCK_MS)
                .map(|_| {
                    self.now += Duration::from_millis(BLOCK_MS);
                    let captured = if self.follows { program * self.volume } else { program };
                    if self.takeover.hear(captured, self.original, self.now) {
                        self.volume = self.takeover.app_volume(self.original);
                    }
                    let engine = self.takeover.gain().map_or(0.0, |gain| captured * gain);
                    engine.max(program * self.volume)
                })
                .collect()
        }

        fn assert_processed(&mut self, program: f32, context: &str) {
            let heard = *self.play(program, 100).last().unwrap();
            let wanted = program * self.original;
            assert!(self.takeover.gain().is_some(), "{context} : effets inactifs");
            assert!((heard / wanted - 1.0).abs() < 0.01, "{context} : {heard} entendu au lieu de {wanted}");
            assert!(self.volume <= ATTENUATION, "{context} : son d'origine encore audible");
        }
    }

    /// Courbe du curseur de volume de l'interface (`VOLUME_CURVE` dans player.js).
    fn slider(position: f32) -> f32 {
        MUSIC_PEAK * position.powi(3)
    }

    #[test]
    fn effects_work_at_every_volume() {
        for follows in [true, false] {
            for position in [1.0, 0.5, 0.3, 0.27, 0.2, 0.1, 0.05, 0.03] {
                for mixer in [1.0, 0.5, 0.1, 0.03, 0.01] {
                    // Sous −115 dB, rien ne s'entend : le moteur a raison de ne pas s'en servir.
                    if slider(position) * mixer < QUIET_FLOOR * 1.5 {
                        continue;
                    }
                    let mut app = App::new(follows, mixer);
                    app.play(slider(position), 4_000);
                    app.assert_processed(slider(position), &format!("suit={follows}, curseur {position}, mélangeur {mixer}"));
                }
            }
        }
    }

    #[test]
    fn loud_music_is_taken_over_as_fast_as_before() {
        for follows in [true, false] {
            let mut app = App::new(follows, 1.0);
            app.play(MUSIC_PEAK, 400);
            assert!(app.takeover.gain().is_some());
        }
    }

    #[test]
    fn volume_can_move_once_live() {
        for follows in [true, false] {
            let mut app = App::new(follows, 1.0);
            app.play(slider(0.1), 4_000);
            app.play(slider(1.0), 2_000);
            app.assert_processed(slider(1.0), "curseur remonté");
            app.play(0.0, 5_000);
            app.assert_processed(slider(0.1), "curseur baissé après une pause");
        }
    }

    /// Un titre qui se tait pendant la mesure ne doit jamais ressortir mille fois trop fort, même à bas volume.
    #[test]
    fn a_gap_during_the_measure_never_blasts() {
        for follows in [true, false] {
            for position in [1.0, 0.3, 0.15, 0.05] {
                for gap in [300, 320, 400, 900, 3_000] {
                    let program = slider(position);
                    let mut app = App::new(follows, 1.0);
                    while !matches!(app.takeover.stage, Stage::Probing { .. }) {
                        app.play(program, BLOCK_MS);
                    }
                    app.play(0.0, gap);
                    let heard = app.play(program, 5_000);
                    let loudest = heard.iter().copied().fold(0.0, f32::max);
                    assert!(loudest <= program * 1.01, "suit={follows}, curseur {position}, trou {gap} ms : {loudest} pour {program}");
                    app.assert_processed(program, &format!("suit={follows}, curseur {position}, trou {gap} ms"));
                }
            }
        }
    }

    /// Une intro presque muette juste avant la musique fausse la mesure : l'app ne doit pas rester muette.
    #[test]
    fn a_quiet_intro_never_leaves_the_app_silent() {
        for follows in [true, false] {
            for intro in (100..2_500).step_by(50) {
                let mut app = App::new(follows, 1.0);
                app.play(3e-5, intro);
                app.play(MUSIC_PEAK, 5_000);
                app.assert_processed(MUSIC_PEAK, &format!("suit={follows}, intro {intro} ms"));
            }
        }
    }

    /// Une capture qui s'éteint dès qu'on y touche ne doit pas faire hacher la musique sans fin.
    #[test]
    fn hopeless_probes_end_on_the_original_sound() {
        let mut app = App::new(true, 1.0);
        for _ in 0..FAILED_PROBES_LIMIT {
            app.takeover.stage = live(1.0, false, MUSIC_PEAK, app.now);
            app.volume = 0.0;
            app.play(MUSIC_PEAK, 1_010);
        }
        let heard = app.play(MUSIC_PEAK, 5_000);
        assert!(heard.iter().all(|peak| *peak == MUSIC_PEAK));
    }

    #[test]
    fn output_follows_the_sound_not_old_sessions() {
        let speakers = Output { default: true, ..Output::default() };
        let old = Output { current: true, ..Output::default() };
        // Retour de VoiceMeeter, lecture en pause : rien n'est actif, la sortie par défaut l'emporte.
        assert_eq!(playing_output(&[old, speakers]), None);
        assert_eq!(playing_output(&[old, Output { active: true, ..speakers }]), Some(1));
        // Un flux oublié, actif mais muet, ne retient pas le moteur sur l'ancienne sortie.
        assert_eq!(playing_output(&[Output { active: true, ..old }, Output { active: true, audible: true, ..speakers }]), Some(1));
        // Sortie par app réglée dans Windows : elle l'emporte sur celle par défaut.
        assert_eq!(playing_output(&[speakers, Output { active: true, ..Output::default() }]), Some(1));
        // À égalité, le moteur reste où il est.
        assert_eq!(playing_output(&[Output { active: true, ..speakers }, Output { active: true, ..old }]), Some(1));
        let twin = Output { active: true, ..Output::default() };
        assert_eq!(playing_output(&[twin, twin]), Some(0));
    }
}
