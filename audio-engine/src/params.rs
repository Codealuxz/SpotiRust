//! Réglages reçus de l'interface et leur forme bornée, de taille fixe, transmise au rappel audio.

pub const MAX_BANDS: usize = 12;

const BASS_DB: Range = Range::new(0.0, 15.0, 0.0);
const MIX: Range = Range::new(0.0, 1.0, 0.0);
const REVERB_SIZE: Range = Range::new(0.5, 6.0, 2.5);
const ECHO_TIME: Range = Range::new(0.08, 0.8, 0.3);
const WIDTH: Range = Range::new(-1.0, 1.0, 0.0);
const VINYL_SPEED: Range = Range::new(0.25, 4.0, 1.0);
const SPEED: Range = Range::new(0.25, 4.0, 1.0);
const VINYL_VOLUME: Range = Range::new(0.0, 1.0, 1.0);
const PAN8D_PERIOD: Range = Range::new(3.0, 20.0, 9.0);
const NORMALIZE: Range = Range::new(0.0, 1.0, 0.0);
const BALANCE: Range = Range::new(-1.0, 1.0, 0.0);
const BAND_FREQUENCY: Range = Range::new(20.0, 20_000.0, 1_000.0);
const BAND_GAIN_DB: Range = Range::new(-12.0, 12.0, 0.0);

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Band {
    pub frequency: f32,
    pub gain_db: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Params {
    pub bass_db: f32,
    pub reverb: f32,
    pub reverb_size: f32,
    pub echo: f32,
    pub echo_time: f32,
    pub pan8d: f32,
    pub pan8d_period: f32,
    pub lowpass: f32,
    /// Compresseur à attaque lente : laisse passer l'impact des kicks puis tasse le reste, d'où le punch.
    pub punch: f32,
    /// Rouvre le haut écrasé par la compression (shelf d'air + exciter) et nettoie le bas-médium boueux. Embellit, ne restaure pas.
    pub enhance: f32,
    /// Retire ce qui est au centre du mixage, la voix en général, en gardant les graves.
    pub karaoke: f32,
    /// Moins de bits et moins d'échantillons : le son granuleux d'une vieille console.
    pub lofi: f32,
    /// Écart entre gauche et droite : −1 ramène au mono, +1 double la largeur.
    pub width: f32,
    pub vinyl: f32,
    /// Vitesse de lecture : le disque tourne plus vite, les craquements se rapprochent.
    pub vinyl_speed: f32,
    /// Volume choisi par l'auditeur : les craquements, ajoutés après lui, doivent le suivre.
    pub vinyl_volume: f32,
    /// Ramène chaque titre vers un même niveau moyen : 0 coupé, 1 l'écart le plus large rattrapé.
    pub normalize: f32,
    /// 1 : les deux oreilles reçoivent la même chose, utile avec un seul écouteur.
    pub mono: f32,
    /// −1 tout à gauche, +1 tout à droite.
    pub balance: f32,
    pub bands: Vec<Band>,
    /// Vitesse rendue par le moteur, hauteur comprise ; `speed_source` est celle demandée au lecteur.
    pub speed_on: bool,
    pub speed: f32,
    pub speed_source: f32,
    pub playing: bool,
}

impl Default for Params {
    fn default() -> Self {
        Self {
            bass_db: BASS_DB.fallback,
            reverb: MIX.fallback,
            reverb_size: REVERB_SIZE.fallback,
            echo: MIX.fallback,
            echo_time: ECHO_TIME.fallback,
            pan8d: MIX.fallback,
            pan8d_period: PAN8D_PERIOD.fallback,
            lowpass: MIX.fallback,
            punch: MIX.fallback,
            enhance: MIX.fallback,
            karaoke: MIX.fallback,
            lofi: MIX.fallback,
            width: WIDTH.fallback,
            vinyl: MIX.fallback,
            vinyl_speed: VINYL_SPEED.fallback,
            vinyl_volume: VINYL_VOLUME.fallback,
            normalize: NORMALIZE.fallback,
            mono: MIX.fallback,
            balance: BALANCE.fallback,
            bands: Vec::new(),
            speed_on: false,
            speed: SPEED.fallback,
            speed_source: SPEED.fallback,
            playing: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Settings {
    pub(crate) bass_db: f32,
    pub(crate) reverb: f32,
    pub(crate) reverb_size: f32,
    pub(crate) echo: f32,
    pub(crate) echo_time: f32,
    pub(crate) pan8d: f32,
    pub(crate) pan8d_period: f32,
    pub(crate) lowpass: f32,
    pub(crate) punch: f32,
    pub(crate) enhance: f32,
    pub(crate) karaoke: f32,
    pub(crate) lofi: f32,
    pub(crate) width: f32,
    pub(crate) vinyl: f32,
    pub(crate) vinyl_speed: f32,
    pub(crate) vinyl_volume: f32,
    pub(crate) normalize: f32,
    pub(crate) mono: f32,
    pub(crate) balance: f32,
    pub(crate) bands: [Band; MAX_BANDS],
    pub(crate) band_count: usize,
    pub(crate) speed_on: bool,
    pub(crate) speed: f32,
    pub(crate) speed_source: f32,
    pub(crate) playing: bool,
}

impl From<&Params> for Settings {
    fn from(params: &Params) -> Self {
        let mut bands = [Band { frequency: BAND_FREQUENCY.fallback, gain_db: BAND_GAIN_DB.fallback }; MAX_BANDS];
        let band_count = params.bands.len().min(MAX_BANDS);
        for (slot, band) in bands.iter_mut().zip(&params.bands) {
            *slot = Band {
                frequency: BAND_FREQUENCY.bound(band.frequency),
                gain_db: BAND_GAIN_DB.bound(band.gain_db),
            };
        }
        Self {
            bass_db: BASS_DB.bound(params.bass_db),
            reverb: MIX.bound(params.reverb),
            reverb_size: REVERB_SIZE.bound(params.reverb_size),
            echo: MIX.bound(params.echo),
            echo_time: ECHO_TIME.bound(params.echo_time),
            pan8d: MIX.bound(params.pan8d),
            pan8d_period: PAN8D_PERIOD.bound(params.pan8d_period),
            lowpass: MIX.bound(params.lowpass),
            punch: MIX.bound(params.punch),
            enhance: MIX.bound(params.enhance),
            karaoke: MIX.bound(params.karaoke),
            lofi: MIX.bound(params.lofi),
            width: WIDTH.bound(params.width),
            vinyl: MIX.bound(params.vinyl),
            vinyl_speed: VINYL_SPEED.bound(params.vinyl_speed),
            vinyl_volume: VINYL_VOLUME.bound(params.vinyl_volume),
            normalize: NORMALIZE.bound(params.normalize),
            mono: MIX.bound(params.mono),
            balance: BALANCE.bound(params.balance),
            bands,
            band_count,
            speed_on: params.speed_on,
            speed: SPEED.bound(params.speed),
            speed_source: SPEED.bound(params.speed_source),
            playing: params.playing,
        }
    }
}

struct Range {
    min: f32,
    max: f32,
    fallback: f32,
}

impl Range {
    const fn new(min: f32, max: f32, fallback: f32) -> Self {
        Self { min, max, fallback }
    }

    fn bound(&self, value: f32) -> f32 {
        if value.is_finite() { value.clamp(self.min, self.max) } else { self.fallback }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostile_values_are_bounded() {
        let params = Params {
            bass_db: f32::INFINITY,
            reverb: f32::NAN,
            reverb_size: -1e30,
            echo: 7.0,
            echo_time: 1e30,
            pan8d: -3.0,
            pan8d_period: f32::NEG_INFINITY,
            lowpass: 2.0,
            punch: 3.0,
            karaoke: -1.0,
            lofi: f32::INFINITY,
            width: f32::NAN,
            vinyl: f32::NAN,
            vinyl_speed: 1e9,
            vinyl_volume: -1.0,
            normalize: f32::NAN,
            mono: 5.0,
            balance: f32::NAN,
            bands: vec![Band { frequency: f32::NAN, gain_db: 1e9 }; 500],
            ..Params::default()
        };
        let settings = Settings::from(&params);

        assert_eq!(settings.bass_db, 0.0);
        assert_eq!(settings.reverb, 0.0);
        assert_eq!(settings.reverb_size, 0.5);
        assert_eq!(settings.echo, 1.0);
        assert_eq!(settings.echo_time, 0.8);
        assert_eq!(settings.pan8d, 0.0);
        assert_eq!(settings.pan8d_period, 9.0);
        assert_eq!(settings.lowpass, 1.0);
        assert_eq!(settings.punch, 1.0);
        assert_eq!([settings.karaoke, settings.lofi, settings.width], [0.0; 3]);
        assert_eq!(settings.vinyl, 0.0);
        assert_eq!(settings.vinyl_speed, 4.0);
        assert_eq!(settings.vinyl_volume, 0.0);
        assert_eq!(settings.normalize, 0.0);
        assert_eq!([settings.mono, settings.balance], [1.0, 0.0]);
        assert_eq!(settings.band_count, MAX_BANDS);
        assert!(settings.bands.iter().all(|band| band.frequency == 1_000.0 && band.gain_db == 12.0));
    }

    #[test]
    fn default_params_are_neutral() {
        let settings = Settings::from(&Params::default());

        assert_eq!(settings.band_count, 0);
        assert_eq!([settings.bass_db, settings.reverb, settings.echo, settings.pan8d, settings.lowpass, settings.punch, settings.vinyl], [0.0; 7]);
    }
}
