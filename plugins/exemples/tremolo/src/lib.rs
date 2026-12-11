use spotirust_plugin::prelude::*;

/// Le volume ondule au rythme d'un oscillateur ; décalé entre les deux canaux, le son tourne autour de la tête.
#[derive(Default)]
struct Tremolo {
    sample_rate: f32,
    rate: f32,
    depth: Smoothed,
    spread: f32,
    lfo: Lfo,
}

impl Effect for Tremolo {
    fn params() -> Vec<Param> {
        vec![
            Param::new("rate", "Vitesse").range(0.5, 16.0).default(5.0).unit("Hz").log(),
            Param::new("depth", "Profondeur").default(0.6).hint("0 : aucun effet, 1 : le son s'éteint au creux de la vague"),
            Param::new("spread", "Écart stéréo").default(0.0).hint("Décale la vague entre gauche et droite"),
            Param::choice("wave", "Forme", &["Sinus", "Triangle", "Carré"]),
        ]
    }

    fn prepare(&mut self, sample_rate: f32) {
        self.sample_rate = sample_rate;
        self.lfo.set(sample_rate, self.rate);
        self.depth.prepare(sample_rate, 0.02);
    }

    fn set(&mut self, id: &str, value: f32) {
        match id {
            "rate" => {
                self.rate = value;
                if self.sample_rate > 0.0 {
                    self.lfo.set(self.sample_rate, value);
                }
            }
            "depth" => self.depth.set(value),
            "spread" => self.spread = value * 0.5,
            "wave" => self.lfo.wave = [Wave::Sine, Wave::Triangle, Wave::Square][value as usize % 3],
            _ => {}
        }
    }

    fn reset(&mut self) {
        self.lfo.reset();
    }

    fn process(&mut self, [left, right]: [f32; 2]) -> [f32; 2] {
        let depth = self.depth.next();
        let gain = |wave: f32| 1.0 - depth * (0.5 - 0.5 * wave);
        let left_gain = gain(self.lfo.at(0.0));
        let right_gain = gain(self.lfo.at(self.spread));
        self.lfo.next();
        [left * left_gain, right * right_gain]
    }
}

export_effect!(Tremolo);
