use spotirust_plugin::prelude::*;

/// Ton effet. Chaque trame stéréo passe dans `process`, 48 000 fois par seconde environ.
#[derive(Default)]
struct MonEffet {
    gain: Smoothed,
}

impl Effect for MonEffet {
    fn params() -> Vec<Param> {
        vec![Param::new("gain", "Volume").range(-24.0, 12.0).default(0.0).unit("dB")]
    }

    fn prepare(&mut self, sample_rate: f32) {
        self.gain.prepare(sample_rate, 0.02);
    }

    fn set(&mut self, id: &str, value: f32) {
        if id == "gain" {
            self.gain.set(db_to_gain(value));
        }
    }

    fn process(&mut self, [left, right]: [f32; 2]) -> [f32; 2] {
        let gain = self.gain.next();
        [left * gain, right * gain]
    }
}

export_effect!(MonEffet);
