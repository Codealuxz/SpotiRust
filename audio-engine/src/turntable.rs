//! Platine : à la pause, le son ralentit jusqu'à l'arrêt ; à la reprise, il repart de zéro jusqu'à sa vitesse.
//! Le son capté passe par une mémoire relue moins vite qu'elle ne se remplit : la hauteur suit la vitesse, comme un disque.

const MEMORY_SECONDS: f32 = 2.0;
const SHORTEST_SECONDS: f32 = 0.1;
const LONGEST_SECONDS: f32 = 1.5;
/// À l'arrêt, le moteur rend la main seul si la pause n'est jamais venue.
const STOPPED_HOLD_SECONDS: f32 = 4.0;
/// Le démarrage attend le premier son : sans lui, la rampe s'écoulerait sur du silence.
const START_WAIT_SECONDS: f32 = 2.0;
/// En fin de démarrage, la lecture rattrape le direct par un fondu : le retard pris pendant la rampe est sauté.
const CATCH_UP_SECONDS: f32 = 0.06;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Spin {
    Down,
    Up,
}

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    Live,
    Braking { elapsed: usize, total: usize },
    Stopped { elapsed: usize },
    Waiting { elapsed: usize, total: usize },
    Starting { elapsed: usize, total: usize },
    CatchingUp { elapsed: usize },
}

pub(crate) struct Turntable {
    sample_rate: f32,
    memory: Vec<[f32; 2]>,
    write: usize,
    read: f64,
    stage: Stage,
}

impl Turntable {
    pub(crate) fn new(sample_rate: f32) -> Self {
        let length = (MEMORY_SECONDS * sample_rate).ceil().max(2.0) as usize;
        Self { sample_rate, memory: vec![[0.0; 2]; length], write: 0, read: 0.0, stage: Stage::Live }
    }

    fn frames(&self, seconds: f32) -> usize {
        (seconds * self.sample_rate).max(1.0) as usize
    }

    pub(crate) fn spin(&mut self, spin: Spin, seconds: f32) {
        let total = self.frames(seconds.clamp(SHORTEST_SECONDS, LONGEST_SECONDS));
        self.read = self.write.saturating_sub(1) as f64;
        self.stage = match spin {
            Spin::Down => Stage::Braking { elapsed: 0, total },
            Spin::Up => Stage::Waiting { elapsed: 0, total },
        };
    }

    fn recall(&self) -> [f32; 2] {
        let length = self.memory.len();
        let base = self.read.floor();
        let fraction = (self.read - base) as f32;
        let first = self.memory[base as usize % length];
        let second = self.memory[(base as usize + 1) % length];
        [0, 1].map(|channel| first[channel] + (second[channel] - first[channel]) * fraction)
    }

    pub(crate) fn process(&mut self, input: [f32; 2]) -> [f32; 2] {
        // Le direct s'écrit aussi en mémoire : un freinage peut partir à tout instant.
        let length = self.memory.len();
        self.memory[self.write % length] = input;
        self.write += 1;
        match self.stage {
            Stage::Live => input,
            Stage::Braking { elapsed, total } => {
                let progress = elapsed as f32 / total as f32;
                // Freinage d'une platine : la vitesse chute vite au début, puis s'éteint en douceur.
                let speed = (1.0 - progress).powi(2);
                let out = self.recall();
                self.read += f64::from(speed);
                self.stage = if elapsed + 1 >= total { Stage::Stopped { elapsed: 0 } } else { Stage::Braking { elapsed: elapsed + 1, total } };
                out.map(|sample| sample * speed.sqrt())
            }
            Stage::Stopped { elapsed } => {
                if elapsed >= self.frames(STOPPED_HOLD_SECONDS) {
                    self.stage = Stage::Live;
                    return input;
                }
                self.stage = Stage::Stopped { elapsed: elapsed + 1 };
                [0.0; 2]
            }
            Stage::Waiting { elapsed, total } => {
                if input != [0.0; 2] {
                    self.read = (self.write - 1) as f64;
                    self.stage = Stage::Starting { elapsed: 0, total };
                    return self.process_starting();
                }
                self.stage = if elapsed >= self.frames(START_WAIT_SECONDS) { Stage::Live } else { Stage::Waiting { elapsed: elapsed + 1, total } };
                [0.0; 2]
            }
            Stage::Starting { .. } => self.process_starting(),
            Stage::CatchingUp { elapsed } => {
                let total = self.frames(CATCH_UP_SECONDS);
                let mix = elapsed as f32 / total as f32;
                let late = self.recall();
                self.read += 1.0;
                self.stage = if elapsed + 1 >= total { Stage::Live } else { Stage::CatchingUp { elapsed: elapsed + 1 } };
                [0, 1].map(|channel| late[channel] * (1.0 - mix) + input[channel] * mix)
            }
        }
    }

    fn process_starting(&mut self) -> [f32; 2] {
        let Stage::Starting { elapsed, total } = self.stage else { return [0.0; 2] };
        let progress = elapsed as f32 / total as f32;
        // Démarrage : le plateau prend vite de l'élan, puis finit de se caler.
        let speed = 1.0 - (1.0 - progress).powi(3);
        let out = self.recall();
        self.read = (self.read + f64::from(speed)).min((self.write - 1) as f64);
        self.stage = if elapsed + 1 >= total { Stage::CatchingUp { elapsed: 0 } } else { Stage::Starting { elapsed: elapsed + 1, total } };
        out.map(|sample| sample * speed.sqrt())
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

    #[test]
    fn live_is_untouched() {
        let mut turntable = Turntable::new(RATE);
        for index in 0..1_000 {
            assert_eq!(turntable.process(tone(index)), tone(index));
        }
    }

    #[test]
    fn braking_ends_in_silence_then_releases() {
        let mut turntable = Turntable::new(RATE);
        turntable.spin(Spin::Down, 0.5);
        let braking: Vec<f32> = (0..24_000).map(|index| turntable.process(tone(index))[0]).collect();
        assert!(braking.iter().all(|sample| sample.is_finite() && sample.abs() <= 0.31));
        assert_eq!(turntable.process(tone(0)), [0.0; 2]);
        for index in 0..(RATE * STOPPED_HOLD_SECONDS) as usize {
            turntable.process(tone(index));
        }
        assert_eq!(turntable.process(tone(5)), tone(5));
    }

    #[test]
    fn starting_waits_for_sound_and_returns_live() {
        let mut turntable = Turntable::new(RATE);
        turntable.spin(Spin::Up, 0.4);
        for _ in 0..4_800 {
            assert_eq!(turntable.process([0.0; 2]), [0.0; 2]);
        }
        let total = (RATE * (0.4 + CATCH_UP_SECONDS)) as usize + 2;
        for index in 0..total {
            let out = turntable.process(tone(index));
            assert!(out.iter().all(|sample| sample.is_finite() && sample.abs() <= 0.31));
        }
        assert_eq!(turntable.process(tone(9)), tone(9));
    }
}
