//! Paroles d'un titre : LRCLIB puis NetEase pour les paroles synchronisées, puis le texte seul (LRCLIB sur une autre
//! version du même titre, lyrics.ovh). Chaque réponse est gardée sur le disque, hors de tout compte : un titre trouvé n'est plus
//! jamais redemandé, un titre sans paroles n'est retenté qu'après quelques jours.

use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use oauth2::reqwest;
use oauth2::url::Url;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::paths;

const GET_URL: &str = "https://lrclib.net/api/get";
const SEARCH_URL: &str = "https://lrclib.net/api/search";
const OVH_URL: &str = "https://api.lyrics.ovh/v1/";
const NETEASE_SEARCH_URL: &str = "https://music.163.com/api/search/get";
const NETEASE_LYRIC_URL: &str = "https://music.163.com/api/song/lyric/v1";
/// Lignes de crédits que NetEase glisse en tête des paroles (parolier, compositeur, arrangeur…).
const NETEASE_CREDITS: [&str; 8] = ["作词", "作曲", "编曲", "制作人", "混音", "母带", "录音", "和声"];
const NETEASE_RESULTS: &str = "8";
const MS_PER_SECOND: f64 = 1000.0;
const USER_AGENT: &str = concat!("SpotiRust/", env!("CARGO_PKG_VERSION"));
const TEXT_LIMIT: usize = 300;
const LYRICS_LIMIT: usize = 100_000;
const DURATION_RANGE: std::ops::RangeInclusive<f64> = 1.0..=7200.0;
/// Écart de durée toléré pour retenir une autre version du même titre.
const DURATION_TOLERANCE: f64 = 3.0;
/// Le titre simplifié (sans « feat. » ni « Remastered ») ratisse plus large : un peu plus de marge, pas davantage.
const LOOSE_TOLERANCE: f64 = 5.0;
const STATUS_NOT_FOUND: u16 = 404;
/// lyrics.ovh répond parfois très lentement : on n'attend pas les 20 s du client.
const OVH_TIMEOUT: Duration = Duration::from_secs(8);
const CACHE_DIR: &str = "lyrics";
const CACHE_VERSION: u64 = 2;
/// Un titre sans paroles est retenté passé ce délai : les services s'enrichissent avec le temps.
const MISS_RETRY: Duration = Duration::from_secs(14 * 24 * 3600);

#[derive(Deserialize)]
pub struct LyricsRequest {
    pub id: u64,
    track: String,
    artist: String,
    #[serde(default)]
    album: String,
    duration: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    #[serde(default)]
    track_name: String,
    #[serde(default)]
    duration: f64,
    #[serde(default)]
    instrumental: bool,
    plain_lyrics: Option<String>,
    synced_lyrics: Option<String>,
}

fn keep(text: Option<String>) -> Option<String> {
    text.filter(|text| !text.trim().is_empty() && text.len() <= LYRICS_LIMIT)
}

impl Entry {
    fn has_text(&self) -> bool {
        self.synced_lyrics.is_some() || self.plain_lyrics.is_some() || self.instrumental
    }

    fn reply(self) -> Value {
        json!({
            "status": "ok",
            "source": "LRCLIB",
            "instrumental": self.instrumental,
            "synced": keep(self.synced_lyrics),
            "plain": keep(self.plain_lyrics),
        })
    }

    /// Une autre version du même titre (durée différente) : ses horodatages tomberaient faux, seul le texte sert.
    fn plain_reply(self) -> Option<Value> {
        keep(self.plain_lyrics).map(|plain| json!({ "status": "ok", "source": "LRCLIB", "instrumental": false, "synced": null, "plain": plain }))
    }
}

#[derive(Deserialize)]
struct NeteaseSearch {
    result: Option<NeteaseResult>,
}

#[derive(Deserialize)]
struct NeteaseResult {
    #[serde(default)]
    songs: Vec<NeteaseSong>,
}

#[derive(Deserialize)]
struct NeteaseSong {
    id: u64,
    #[serde(default)]
    name: String,
    #[serde(default)]
    duration: f64,
    #[serde(default)]
    artists: Vec<NeteaseArtist>,
}

#[derive(Deserialize)]
struct NeteaseArtist {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
struct NeteaseLyric {
    lrc: Option<NeteaseLrc>,
    yrc: Option<NeteaseLrc>,
}

#[derive(Deserialize)]
struct NeteaseLrc {
    #[serde(default)]
    lyric: String,
}

#[derive(Deserialize)]
struct OvhReply {
    lyrics: Option<String>,
}

fn clean(text: &str) -> String {
    text.trim().chars().filter(|c| !c.is_control()).take(TEXT_LIMIT).collect()
}

/// Titre sans ses mentions d'édition : « Song (feat. X) - Remastered 2011 » devient « song ».
fn simplified(title: &str) -> String {
    let mut out = String::new();
    let mut depth = 0usize;
    for c in title.chars() {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    let out = out.split(" - ").next().unwrap_or_default();
    let lowered = out.to_lowercase();
    let cut = [" feat.", " feat ", " ft.", " ft "].iter().filter_map(|mark| lowered.find(mark)).min().unwrap_or(lowered.len());
    lowered[..cut].split_whitespace().collect::<Vec<_>>().join(" ")
}

fn fetch<T: for<'de> Deserialize<'de>>(http: &reqwest::blocking::Client, url: Url, timeout: Option<Duration>) -> Result<Option<T>, String> {
    let mut request = http.get(url).header("User-Agent", USER_AGENT);
    if let Some(timeout) = timeout {
        request = request.timeout(timeout);
    }
    let response = request.send().map_err(|e| e.to_string())?;
    let status = response.status();
    if status.as_u16() == STATUS_NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(format!("statut {}", status.as_u16()));
    }
    let text = response.text().map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map(Some).map_err(|e| e.to_string())
}

fn lrclib<T: for<'de> Deserialize<'de>>(http: &reqwest::blocking::Client, base: &str, query: &[(&str, &str)]) -> Result<Option<T>, String> {
    fetch(http, Url::parse_with_params(base, query).map_err(|e| e.to_string())?, None)
}

/// Meilleure version d'une recherche : même titre (simplifié), durée proche, paroles synchronisées de préférence.
fn pick(candidates: Vec<Entry>, wanted: &str, duration: f64, tolerance: f64) -> Option<Entry> {
    let mut matching: Vec<Entry> = candidates
        .into_iter()
        .filter(|entry| entry.has_text() && simplified(&entry.track_name) == wanted && (entry.duration - duration).abs() <= tolerance)
        .collect();
    let best = matching.iter().position(|entry| entry.synced_lyrics.is_some()).unwrap_or(0);
    (!matching.is_empty()).then(|| matching.swap_remove(best))
}

fn from_lrclib(http: &reqwest::blocking::Client, track: &str, artist: &str, album: &str, duration: f64) -> Result<Option<Entry>, String> {
    let seconds = duration.round().to_string();
    let exact = [("track_name", track), ("artist_name", artist), ("album_name", album), ("duration", seconds.as_str())];
    if let Some(entry) = lrclib::<Entry>(http, GET_URL, &exact)?.filter(Entry::has_text) {
        return Ok(Some(entry));
    }
    // L'album diffère souvent d'une édition à l'autre : on retient la version de même durée.
    // La recherche est approximative : sans le même titre, ce seraient les paroles d'une autre chanson.
    let wanted = simplified(track);
    let named = lrclib::<Vec<Entry>>(http, SEARCH_URL, &[("track_name", track), ("artist_name", artist)])?.unwrap_or_default();
    if let Some(entry) = pick(named, &wanted, duration, DURATION_TOLERANCE) {
        return Ok(Some(entry));
    }
    if wanted.is_empty() {
        return Ok(None);
    }
    let loose = lrclib::<Vec<Entry>>(http, SEARCH_URL, &[("track_name", wanted.as_str()), ("artist_name", artist)])?.unwrap_or_default();
    if let Some(entry) = pick(loose, &wanted, duration, LOOSE_TOLERANCE) {
        return Ok(Some(entry));
    }
    let words = format!("{artist} {wanted}");
    let broad = lrclib::<Vec<Entry>>(http, SEARCH_URL, &[("q", words.as_str())])?.unwrap_or_default();
    Ok(pick(broad, &wanted, duration, LOOSE_TOLERANCE))
}

/// Dernier recours LRCLIB : même titre et même artiste, durée quelconque (édition, version longue…), texte seul.
fn plain_from_lrclib(http: &reqwest::blocking::Client, track: &str, artist: &str) -> Result<Option<Value>, String> {
    let wanted = simplified(track);
    if wanted.is_empty() {
        return Ok(None);
    }
    let words = format!("{artist} {wanted}");
    let found = lrclib::<Vec<Entry>>(http, SEARCH_URL, &[("q", words.as_str())])?.unwrap_or_default();
    Ok(found
        .into_iter()
        .filter(|entry| entry.plain_lyrics.is_some() && simplified(&entry.track_name) == wanted)
        .find_map(Entry::plain_reply))
}

fn stamp(ms: u64) -> String {
    format!("{:02}:{:02}.{:02}", ms / 60_000, (ms / 1000) % 60, (ms % 1000) / 10)
}

fn is_credit(text: &str) -> bool {
    NETEASE_CREDITS.iter().any(|mark| text.contains(mark))
}

/// Paroles mot par mot de NetEase (« [début,durée](début,durée,0)mot… ») traduites en LRC enrichi (« [mm:ss.xx]<mm:ss.xx>mot »).
fn words_to_lrc(yrc: &str) -> String {
    let mut out = String::new();
    for line in yrc.lines() {
        let Some(rest) = line.strip_prefix('[') else { continue };
        let Some((head, body)) = rest.split_once(']') else { continue };
        let Some(start) = head.split(',').next().and_then(|value| value.trim().parse::<u64>().ok()) else { continue };
        let mut text = String::new();
        for piece in body.split('(').skip(1) {
            let Some((timing, word)) = piece.split_once(')') else { continue };
            let Some(at) = timing.split(',').next().and_then(|value| value.trim().parse::<u64>().ok()) else { continue };
            text.push_str(&format!("<{}>{}", stamp(at), word));
        }
        if !text.is_empty() && !is_credit(&text) {
            out.push_str(&format!("[{}]{}\n", stamp(start), text.trim_end()));
        }
    }
    out
}

fn without_credits(lrc: &str) -> String {
    lrc.lines().filter(|line| !is_credit(line)).collect::<Vec<_>>().join("\n")
}

/// NetEase couvre beaucoup de titres absents de LRCLIB, avec des paroles horodatées, parfois mot par mot. Son API n'est
/// pas documentée : une réponse inattendue compte comme « rien trouvé ». `words_only` : seules les paroles mot par mot
/// intéressent, celles par ligne étant déjà trouvées ailleurs.
fn from_netease(http: &reqwest::blocking::Client, track: &str, artist: &str, duration: f64, words_only: bool) -> Result<Option<Value>, String> {
    let wanted = simplified(track);
    if wanted.is_empty() {
        return Ok(None);
    }
    let words = format!("{artist} {wanted}");
    let search = Url::parse_with_params(NETEASE_SEARCH_URL, &[("type", "1"), ("limit", NETEASE_RESULTS), ("s", words.as_str())]).map_err(|e| e.to_string())?;
    let songs = fetch::<NeteaseSearch>(http, search, Some(OVH_TIMEOUT))?.and_then(|reply| reply.result).map(|result| result.songs).unwrap_or_default();
    let artist = artist.to_lowercase();
    for song in songs {
        let same_title = simplified(&song.name) == wanted;
        let same_artist = song.artists.iter().any(|candidate| candidate.name.to_lowercase() == artist);
        if !same_title || !same_artist || (song.duration / MS_PER_SECOND - duration).abs() > DURATION_TOLERANCE {
            continue;
        }
        let id = song.id.to_string();
        let url = Url::parse_with_params(NETEASE_LYRIC_URL, &[("id", id.as_str()), ("lv", "1"), ("yv", "1")]).map_err(|e| e.to_string())?;
        let Some(reply) = fetch::<NeteaseLyric>(http, url, Some(OVH_TIMEOUT))? else { continue };
        let by_word = reply.yrc.map(|yrc| words_to_lrc(&yrc.lyric)).filter(|lrc| !lrc.is_empty());
        let by_line = if words_only { None } else { reply.lrc.map(|lrc| without_credits(&lrc.lyric)) };
        if let Some(synced) = keep(by_word.or(by_line)).filter(|text| text.contains('[')) {
            return Ok(Some(json!({ "status": "ok", "source": "NetEase", "instrumental": false, "synced": synced, "plain": null })));
        }
    }
    Ok(None)
}

/// lyrics.ovh ne donne que le texte, parfois précédé d'une ligne d'en-tête (« Paroles de la chanson … »).
fn from_ovh(http: &reqwest::blocking::Client, track: &str, artist: &str) -> Result<Option<Value>, String> {
    let mut url = Url::parse(OVH_URL).map_err(|e| e.to_string())?;
    url.path_segments_mut().map_err(|()| "adresse invalide".to_string())?.pop_if_empty().push(artist).push(track);
    let Some(reply) = fetch::<OvhReply>(http, url, Some(OVH_TIMEOUT))? else {
        return Ok(None);
    };
    let text = reply.lyrics.unwrap_or_default().replace("\r\n", "\n");
    let mut lines: Vec<&str> = text.lines().collect();
    if lines.first().is_some_and(|line| line.starts_with("Paroles de la chanson")) {
        lines.remove(0);
    }
    let plain = lines.join("\n").trim().to_string();
    Ok(keep(Some(plain)).map(|plain| json!({ "status": "ok", "source": "lyrics.ovh", "instrumental": false, "synced": null, "plain": plain })))
}

fn find(http: &reqwest::blocking::Client, request: &LyricsRequest) -> Result<Value, String> {
    let (track, artist, album) = (clean(&request.track), clean(&request.artist), clean(&request.album));
    if track.is_empty() || artist.is_empty() || !DURATION_RANGE.contains(&request.duration) {
        return Err("demande invalide".to_string());
    }
    // Une banque en panne ne doit pas bloquer les suivantes. Seule une panne de LRCLIB, la banque principale, empêche
    // de retenir « pas de paroles » : les autres sont trop instables pour ça.
    let mut failure = None;
    let mut note = |source: &str, error: String| {
        eprintln!("[paroles] {source} : {error}");
        if source == "LRCLIB" {
            failure.get_or_insert(error);
        }
    };
    let mut plain_match = None;
    match from_lrclib(http, &track, &artist, &album, request.duration) {
        Ok(Some(entry)) if entry.instrumental => return Ok(entry.reply()),
        // Synchro par ligne seulement : NetEase a peut-être le mot par mot, qui suit les accélérations du chant.
        Ok(Some(entry)) if entry.synced_lyrics.is_some() => {
            let has_words = entry.synced_lyrics.as_deref().is_some_and(|text| text.contains('<'));
            if !has_words {
                match from_netease(http, &track, &artist, request.duration, true) {
                    Ok(Some(reply)) => return Ok(reply),
                    Ok(None) => {}
                    Err(error) => note("NetEase", error),
                }
            }
            return Ok(entry.reply());
        }
        Ok(entry) => plain_match = entry,
        Err(error) => note("LRCLIB", error),
    }
    match from_netease(http, &track, &artist, request.duration, false) {
        Ok(Some(reply)) => return Ok(reply),
        Ok(None) => {}
        Err(error) => note("NetEase", error),
    }
    if let Some(entry) = plain_match {
        return Ok(entry.reply());
    }
    match plain_from_lrclib(http, &track, &artist) {
        Ok(Some(reply)) => return Ok(reply),
        Ok(None) => {}
        Err(error) => note("LRCLIB", error),
    }
    let title = simplified(&track);
    match from_ovh(http, if title.is_empty() { &track } else { &title }, &artist) {
        Ok(Some(reply)) => return Ok(reply),
        Ok(None) => {}
        Err(error) => note("lyrics.ovh", error),
    }
    failure.map_or_else(|| Ok(json!({ "status": "none" })), Err)
}

/// Clé du cache : artiste, titre simplifié et durée à la seconde, hachés (FNV-1a, stable d'une version à l'autre).
fn cache_path(request: &LyricsRequest) -> Option<PathBuf> {
    let key = format!("{}|{}|{}", clean(&request.artist).to_lowercase(), simplified(&clean(&request.track)), request.duration.round());
    let hash = key.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3));
    paths::data_dir().map(|dir| dir.join(CACHE_DIR).join(format!("{hash:016x}.json")))
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

fn cached(path: &PathBuf) -> Option<Value> {
    let stored: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    if stored.get("version")?.as_u64()? != CACHE_VERSION {
        return None;
    }
    let reply = stored.get("reply")?.clone();
    let missing = reply.get("status").and_then(Value::as_str) == Some("none");
    let age = now_secs().saturating_sub(stored.get("at")?.as_u64()?);
    (!missing || age < MISS_RETRY.as_secs()).then_some(reply)
}

pub fn lookup(http: &reqwest::blocking::Client, request: &LyricsRequest) -> Value {
    let path = cache_path(request);
    if let Some(reply) = path.as_ref().and_then(cached) {
        return reply;
    }
    match find(http, request) {
        Ok(reply) => {
            if let Some(path) = path {
                let stored = json!({ "version": CACHE_VERSION, "at": now_secs(), "reply": reply });
                if let Err(error) = paths::write_private(&path, stored.to_string().as_bytes()) {
                    eprintln!("[paroles] cache non écrit : {error}");
                }
            }
            reply
        }
        Err(error) => {
            eprintln!("[paroles] {error}");
            json!({ "status": "error" })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{simplified, words_to_lrc};

    #[test]
    fn netease_words_become_enhanced_lrc() {
        let yrc = "{\"t\":0,\"c\":[]}\n[1000,900](1000,300,0)作词 : X\n[23550,1200](23550,120,0)Yeah (23670,500,0)baby\n";
        assert_eq!(words_to_lrc(yrc), "[00:23.55]<00:23.55>Yeah <00:23.67>baby\n");
    }

    #[test]
    fn edition_marks_are_dropped() {
        assert_eq!(simplified("Bohemian Rhapsody - Remastered 2011"), "bohemian rhapsody");
        assert_eq!(simplified("Yellow (feat. Someone) [Live]"), "yellow");
        assert_eq!(simplified("Song ft. Other"), "song");
        assert_eq!(simplified("  Plain   Title "), "plain title");
    }
}
