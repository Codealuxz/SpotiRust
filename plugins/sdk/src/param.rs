/// Forme du réglage dans l'interface de SpotiRust.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ParamKind {
    /// Potard entre `min` et `max`.
    Slider,
    /// Interrupteur : la valeur vaut 0 ou 1.
    Toggle,
    /// Liste de choix : la valeur est l'indice du choix, de 0 à `options.len() - 1`.
    Choice,
}

/// Un réglage d'effet, construit à la chaîne :
///
/// ```ignore
/// Param::new("cutoff", "Coupure").range(20.0, 20_000.0).default(1_000.0).unit("Hz").log()
/// Param::toggle("sync", "Synchro tempo").default(1.0)
/// Param::choice("shape", "Forme", &["Sinus", "Triangle", "Carré"])
/// ```
#[derive(Clone, Debug)]
pub struct Param {
    pub id: &'static str,
    pub name: &'static str,
    pub kind: ParamKind,
    pub min: f32,
    pub max: f32,
    pub default: f32,
    pub step: f32,
    pub unit: &'static str,
    pub logarithmic: bool,
    pub options: &'static [&'static str],
    pub hint: &'static str,
}

impl Param {
    /// Potard de 0 à 1, à 0 par défaut. `id` ne doit contenir que des lettres, chiffres, `-` ou `_`.
    pub fn new(id: &'static str, name: &'static str) -> Self {
        Self { id, name, kind: ParamKind::Slider, min: 0.0, max: 1.0, default: 0.0, step: 0.0, unit: "", logarithmic: false, options: &[], hint: "" }
    }

    pub fn toggle(id: &'static str, name: &'static str) -> Self {
        Self { kind: ParamKind::Toggle, step: 1.0, ..Self::new(id, name) }
    }

    pub fn choice(id: &'static str, name: &'static str, options: &'static [&'static str]) -> Self {
        let max = options.len().saturating_sub(1) as f32;
        Self { kind: ParamKind::Choice, max, step: 1.0, options, ..Self::new(id, name) }
    }

    pub fn range(mut self, min: f32, max: f32) -> Self {
        self.min = min.min(max);
        self.max = max.max(min);
        self.default = self.default.clamp(self.min, self.max);
        self
    }

    pub fn default(mut self, value: f32) -> Self {
        self.default = value.clamp(self.min, self.max);
        self
    }

    /// Pas du potard (0 : continu).
    pub fn step(mut self, step: f32) -> Self {
        self.step = step.max(0.0);
        self
    }

    /// Unité affichée après la valeur : `"Hz"`, `"dB"`, `"ms"`, `"%"`…
    pub fn unit(mut self, unit: &'static str) -> Self {
        self.unit = unit;
        self
    }

    /// Potard à course logarithmique, pour les fréquences et les durées. `min` doit être positif.
    pub fn log(mut self) -> Self {
        self.logarithmic = self.min > 0.0;
        self
    }

    /// Phrase d'aide affichée au survol.
    pub fn hint(mut self, hint: &'static str) -> Self {
        self.hint = hint;
        self
    }

    pub fn clamp(&self, value: f32) -> f32 {
        let value = if value.is_finite() { value.clamp(self.min, self.max) } else { self.default };
        if self.step > 0.0 { (self.min + ((value - self.min) / self.step).round() * self.step).min(self.max) } else { value }
    }
}

fn escape(text: &str, out: &mut String) {
    out.push('"');
    for character in text.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            control if (control as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", control as u32)),
            other => out.push(other),
        }
    }
    out.push('"');
}

fn number(value: f32) -> String {
    if value.is_finite() { format!("{value}") } else { "0".into() }
}

/// Description lue par SpotiRust au chargement : `{"abi":1,"params":[…]}`.
/// Une valeur que l'effet publie pour l'interface : niveau, tempo, tonalité…
/// Le script la lit avec `spotirust.effect.outputs()` ou `spotirust.effect.watch()`.
#[derive(Clone, Debug)]
pub struct Output {
    pub id: String,
    pub name: String,
}

impl Output {
    pub fn new(id: impl Into<String>, name: impl Into<String>) -> Self {
        Self { id: id.into(), name: name.into() }
    }

    /// `count` sorties numérotées : `band0`, `band1`… Pratique pour un spectre.
    pub fn series(prefix: &str, name: &str, count: usize) -> Vec<Self> {
        (0..count).map(|index| Self::new(format!("{prefix}{index}"), format!("{name} {}", index + 1))).collect()
    }
}

pub(crate) fn describe(params: &[Param], outputs: &[Output]) -> String {
    let mut out = format!("{{\"abi\":{},\"block\":{},\"params\":[", crate::ABI_VERSION, crate::BLOCK_FRAMES);
    for (index, param) in params.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        let kind = match param.kind {
            ParamKind::Slider => "slider",
            ParamKind::Toggle => "toggle",
            ParamKind::Choice => "choice",
        };
        out.push_str("{\"id\":");
        escape(param.id, &mut out);
        out.push_str(",\"name\":");
        escape(param.name, &mut out);
        out.push_str(&format!(
            ",\"kind\":\"{kind}\",\"min\":{},\"max\":{},\"default\":{},\"step\":{},\"log\":{},\"unit\":",
            number(param.min),
            number(param.max),
            number(param.default),
            number(param.step),
            param.logarithmic
        ));
        escape(param.unit, &mut out);
        out.push_str(",\"hint\":");
        escape(param.hint, &mut out);
        out.push_str(",\"options\":[");
        for (position, option) in param.options.iter().enumerate() {
            if position > 0 {
                out.push(',');
            }
            escape(option, &mut out);
        }
        out.push_str("]}");
    }
    out.push_str("],\"outputs\":[");
    for (index, output) in outputs.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"id\":");
        escape(&output.id, &mut out);
        out.push_str(",\"name\":");
        escape(&output.name, &mut out);
        out.push('}');
    }
    out.push_str(&format!("],\"output_count\":{}}}", outputs.len()));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn description_is_valid_json_shape() {
        let params = [Param::new("cut\"off", "Coupure").range(20.0, 20_000.0).default(1_000.0).unit("Hz").log(), Param::choice("shape", "Forme", &["A", "B"])];
        let text = describe(&params, &Output::series("band", "Bande", 2));
        assert!(text.ends_with("\"output_count\":2}"), "{text}");
        assert!(text.contains("{\"id\":\"band1\",\"name\":\"Bande 2\"}"));
        assert!(text.starts_with("{\"abi\":1,"));
        assert!(text.contains("\"id\":\"cut\\\"off\""));
        assert!(text.contains("\"log\":true"));
        assert!(text.contains("\"options\":[\"A\",\"B\"]"));
    }

    #[test]
    fn values_are_clamped_and_stepped() {
        let param = Param::new("x", "X").range(0.0, 10.0).step(2.0);
        assert_eq!(param.clamp(5.2), 6.0);
        assert_eq!(param.clamp(99.0), 10.0);
        assert_eq!(param.clamp(f32::NAN), 0.0);
    }
}
