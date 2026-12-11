use spotirust_plugin::prelude::*;

/// Son de console 8 bits : moins de niveaux (bits) et moins d'échantillons par seconde.
#[derive(Default)]
struct Bitcrusher {
    bits: f32,
    hold: f32,
    counter: f32,
    held: [f32; 2],
    mix: Smoothed,
}

impl Effect for Bitcrusher {
    fn params() -> Vec<Param> {
        vec![
            Param::new("bits", "Bits").range(2.0, 16.0).default(8.0).step(1.0).hint("Moins de bits, plus de grain"),
            Param::new("downsample", "Sous-échantillonnage").range(1.0, 40.0).default(6.0).step(1.0).unit("×"),
            Param::new("mix", "Mélange").default(1.0),
        ]
    }

    fn prepare(&mut self, sample_rate: f32) {
        self.mix.prepare(sample_rate, 0.02);
    }

    fn set(&mut self, id: &str, value: f32) {
        match id {
            "bits" => self.bits = value,
            "downsample" => self.hold = value,
            "mix" => self.mix.set(value),
            _ => {}
        }
    }

    fn reset(&mut self) {
        self.counter = 0.0;
        self.held = [0.0; 2];
    }

    fn process(&mut self, frame: [f32; 2]) -> [f32; 2] {
        self.counter += 1.0;
        if self.counter >= self.hold {
            self.counter = 0.0;
            let levels = 2f32.powf(self.bits - 1.0);
            self.held = frame.map(|sample| (sample * levels).round() / levels);
        }
        let amount = self.mix.next();
        [mix(frame[0], self.held[0], amount), mix(frame[1], self.held[1], amount)]
    }
}

export_effect!(Bitcrusher);
