// Les banques de paroles glissent dans le texte le titre, les artistes, les crédits et les noms de couplets.
// Rien de tout ça ne se chante : ces lignes sont retirées avant l'affichage.
const LRC_TAG = /^\[(ar|al|ti|au|by|re|ve|tool|length|offset)\s*:/i;
const LABELS = '(?:songs?\\s+)?title|artists?|album|singers?|lyrics?|lyricists?|lyrics\\s+and\\s+music|words|music|vocals?|backing\\s+vocals?|composers?|songwriters?|writers?|producers?|co-?producers?|executive\\s+producers?|arrangers?|arrangements?|mix(?:ing)?|mastering|(?:mixing|mastering|recording)?\\s*engineers?|publishers?|label|copyright|paroles|musique|compositeurs?|auteurs?|producteurs?|artistes?|titre';
const CREDIT_VERBS = 'written|composed|produced|co-?produced|arranged|performed|mixed|mastered|recorded|engineered|lyrics|music|words|vocals|paroles|écrit|composé|produit';
const LABELLED = new RegExp(`^(?:(?:${LABELS})|(?:${CREDIT_VERBS})(?:\\s*(?:,|&|/|and|et)\\s*(?:${CREDIT_VERBS}))*\\s+(?:by|de|par))\\s*[:：]`, 'i');
// Sans deux-points, « written by the stars » peut être un vrai vers : seulement tout au début du titre.
const SIGNED = new RegExp(`^(?:${CREDIT_VERBS})(?:\\s*(?:,|&|/|and|et)\\s*(?:${CREDIT_VERBS}))*\\s+(?:by|par)\\s+\\S`, 'i');
// Mot par mot, ces rôles arrivent caractère par caractère : ils se cherchent sans les espaces.
// Un rôle chinois avant les deux-points. « Il dit : … » est une parole : seuls les mots de métier comptent.
const CHINESE_ROLE = /^[^:：]{0,20}(?:作词|作詞|作曲|编曲|編曲|填词|制作|製作|监制|監製|混音|母带|母帶|录音|錄音|和声|和聲|吉他|贝斯|鼓手|键盘|弦乐|歌名|歌曲|歌手|演唱|原唱|专辑|出品|发行|發行|统筹|企划)[^:：]{0,20}[:：]/;
const SECTION_NAMES = 'verse|chorus|pre-?chorus|post-?chorus|bridge|hook|intro|outro|refrain|interlude|couplet|pont|pré-?refrain';
const SECTION = new RegExp(`^(?:[\\[(]\\s*(?:${SECTION_NAMES})\\s*\\d*\\s*(?:[:：\\-–][^\\])]{0,80})?[\\])]|(?:${SECTION_NAMES})\\s*\\d*\\s*[:：]?)$`, 'i');
const SECTION_SINGER = new RegExp(`^(?:${SECTION_NAMES})\\s*\\d*\\s*[:：]\\s*(.+)$`, 'i');
const SEPARATOR = /\s+[-–—|/]\s+/;
// Le titre seul en première ligne peut être chanté : il n'est retiré que posé à 0 s devant un long blanc.
const OPENING_SECONDS = 1;
const SILENCE_SECONDS = 4;

const plainKey = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const withoutEdition = (title) => String(title ?? '').replace(/[([][^)\]]*[)\]]/g, ' ').split(/\s+[-–—]\s+/)[0].replace(/\s(?:feat|ft)\.?\s.*$/i, '');

function namesOf(track) {
  const titles = new Set([plainKey(track?.name), plainKey(withoutEdition(track?.name))].filter(Boolean));
  const artists = new Set((track?.artists ?? []).map((artist) => plainKey(artist?.name)).filter(Boolean));
  return { titles, artists };
}

const isTitle = (text, { titles }) => titles.has(plainKey(text)) || titles.has(plainKey(withoutEdition(text)));
// « A, B & C » : tous les noms cités sont des artistes du titre, ou l'ensemble en est un (« Tyler, The Creator »).
const isArtist = (text, { artists }) => artists.has(plainKey(text)) || text.split(/\s*(?:,|&|\/|、|\sx\s|\sfeat\.?\s|\sft\.?\s|\sand\s|\set\s)\s*/i).filter(Boolean).every((name) => artists.has(plainKey(name)));

function isHeading(text, names) {
  const parts = text.split(SEPARATOR);
  for (let cut = 1; cut < parts.length; cut += 1) {
    const [left, right] = [parts.slice(0, cut).join(' - '), parts.slice(cut).join(' - ')];
    if ((isTitle(left, names) && isArtist(right, names)) || (isArtist(left, names) && isTitle(right, names))) return true;
  }
  const signed = /^(.+?)\s+(?:by|par)\s+(.+)$/i.exec(text);
  return Boolean(signed && isTitle(signed[1], names) && isArtist(signed[2], names));
}

function isCredit(text, names) {
  if (LRC_TAG.test(text) || LABELLED.test(text) || CHINESE_ROLE.test(text.replace(/\s+/g, '')) || SECTION.test(text) || isHeading(text, names)) return true;
  const singer = SECTION_SINGER.exec(text)?.[1];
  return Boolean(singer && isArtist(singer, names));
}

// `lines` : { text, time? } dans l'ordre. Les lignes vides sont gardées, ce sont des pauses.
export function withoutCredits(lines, track) {
  const names = namesOf(track);
  let opening = true;
  return lines.filter((line, index) => {
    const text = line.text.trim();
    if (!text) return true;
    if (isCredit(text, names)) return false;
    if (!opening) return true;
    if (SIGNED.test(text)) return false;
    const alone = line.time < OPENING_SECONDS && (lines[index + 1]?.time ?? 0) - line.time > SILENCE_SECONDS;
    if (alone && (isTitle(text, names) || isArtist(text, names) || SEPARATOR.test(text) && text.split(SEPARATOR).some((part) => isTitle(part, names)))) return false;
    opening = false;
    return true;
  });
}
