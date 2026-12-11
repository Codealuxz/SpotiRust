use spotirust_plugin::prelude::*;

/// Radio de chambre : bande passante réduite, pleurage de bande, saturation douce et souffle.
#[derive(Default)]
struct Lofi {
    sample_rate: f32,
    amount: Smoothed,
    low: [Biquad; 2],
    high: [Biquad; 2],
    wobble: Lfo,
    delay: [DelayLine; 2],
    noise: u32,
    hiss: f32,
    drive: f32,
}

const WOBBLE_DEPTH_SECONDS: f32 = 0.0015;

impl Lofi {
    fn filters(&mut self) {
        for channel in 0..2 {
            self.low[channel].set(FilterShape::LowPass, self.sample_rate, 4_200.0, 0.8);
            self.high[channel].set(FilterShape::HighPass, self.sample_rate, 180.0, 0.7);
        }
    }

    /// Bruit blanc sans dépendance : un générateur à décalage de bits suffit pour du souffle.
    fn white(&mut self) -> f32 {
        self.noise ^= self.noise << 13;
        self.noise ^= self.noise >> 17;
        self.noise ^= self.noise << 5;
        (self.noise as f32 / u32::MAX as f32) * 2.0 - 1.0
    }
}

impl Effect for Lofi {
    fn params() -> Vec<Param> {
        vec![
            Param::new("amount", "Intensité").default(0.7),
            Param::new("wobble", "Pleurage").range(0.0, 2.0).default(0.6).unit("Hz").hint("L'ondulation d'une cassette usée"),
            Param::new("drive", "Saturation").default(0.4),
            Param::new("hiss", "Souffle").default(0.25),
        ]
    }

    fn prepare(&mut self, sample_rate: f32) {
        self.sample_rate = sample_rate;
        self.noise = 0x9e37_79b9;
        self.amount.prepare(sample_rate, 0.05);
        self.filters();
        for line in &mut self.delay {
            line.prepare(sample_rate, 0.02);
        }
    }

    fn set(&mut self, id: &str, value: f32) {
        match id {
            "amount" => self.amount.set(value),
            "wobble" => self.wobble.set(self.sample_rate.max(1.0), value),
            "drive" => self.drive = value,
            "hiss" => self.hiss = value,
            _ => {}
        }
    }

    fn reset(&mut self) {
        for channel in 0..2 {
            self.low[channel].reset();
            self.high[channel].reset();
            self.delay[channel].clear();
        }
    }

    fn process(&mut self, frame: [f32; 2]) -> [f32; 2] {
        let amount = self.amount.next();
        let delay = (1.0 + self.wobble.next()) * WOBBLE_DEPTH_SECONDS * self.sample_rate + 1.0;
        let hiss = self.white() * self.hiss * 0.01;
        let gain = 1.0 + self.drive * 4.0;
        let mut out = frame;
        for channel in 0..2 {
            self.delay[channel].push(frame[channel]);
            let wobbled = self.delay[channel].read(delay);
            let filtered = self.high[channel].process(self.low[channel].process(wobbled));
            let warm = soft_clip(filtered * gain) / gain.sqrt();
            out[channel] = mix(frame[channel], warm + hiss, amount);
        }
        out
    }
}

export_effect!(Lofi);
