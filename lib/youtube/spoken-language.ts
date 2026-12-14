/** Any chosen language filters. An empty list does not. */
export function isSpecificLanguageChoice(codes: string[]): boolean {
  return codes.length > 0;
}

/** Bump this when the reading rules change, so a stored language is read again. */
export const LANGUAGE_READ_VERSION = 3;

type WordScore = { lang: string; points: number };

const WORDS = new Map<string, WordScore[]>();

function addWords(lang: string, points: number, words: string[]) {
  for (const word of words) {
    const row = WORDS.get(word) ?? [];
    row.push({ lang, points });
    WORDS.set(word, row);
  }
}

addWords("fr", 2, ["pour", "avec", "dans", "vous", "cette", "nous", "pourquoi", "chez", "aussi", "cest", "sont", "comment", "votre", "notre", "plus", "mais", "une", "les", "des", "est", "pas", "sur", "aux", "tout", "bien", "fait", "suis", "mon", "ton", "son", "qui"]);
addWords("fr", 1, ["que"]);
addWords("es", 1, ["que"]);
addWords("pt", 1, ["que"]);
addWords("en", 2, ["the", "your", "what", "with", "this", "from", "about", "that", "have", "just", "how"]);
addWords("en", 1, ["and", "for", "you", "are", "was", "not", "but", "our", "when", "why", "can", "will", "its", "new", "best"]);
addWords("es", 2, ["tambien", "porque", "esta", "estan", "como", "los", "las", "mas", "hay", "ninos"]);
addWords("es", 1, ["para", "con", "una", "por", "del", "este", "muy", "pero", "todo", "sus"]);
addWords("pt", 2, ["nao", "voce", "tambem", "estao", "obrigado", "sao", "numa"]);
addWords("pt", 1, ["para", "com", "uma", "por", "mais", "dos", "das", "seu", "sua", "muito", "mas", "como", "ela", "ele"]);
addWords("it", 2, ["perche", "questo", "questa", "degli", "delle", "anche", "piu", "sono", "nella", "sulla", "quando", "della"]);
addWords("it", 1, ["che", "non", "per", "con", "una", "come", "tutto", "molto", "del"]);
addWords("de", 2, ["nicht", "fur", "und", "eine", "ich", "das", "auf", "ist", "sich", "auch", "ein"]);
addWords("de", 1, ["der", "die", "mit", "von", "den", "dem", "wie", "wir", "sie", "zum"]);
addWords("nl", 2, ["niet", "het", "een", "deze", "wordt", "naar", "voor", "zijn", "geen"]);
addWords("nl", 1, ["van", "met", "dat", "ook", "maar", "wat", "over", "aan", "bij", "uit", "nog"]);
addWords("pl", 2, ["sie", "jest", "tylko", "przez", "dlaczego", "ktory", "ktora", "tego", "zeby", "oraz"]);
addWords("pl", 1, ["nie", "jak", "ale", "czy", "dla", "juz", "tym", "jego"]);
/* Swedish. `å ä ö` are not proof on their own (Danish and Norwegian share
   `å`, German shares `ä`/`ö`), so distinct words carry the vote. Accented forms
   are stored folded: `små`→`sma`, `även`→`aven`, `också`→`ocksa`. Two-letter
   words are dropped by the token filter, which is why `är` and `på` are absent.
   `för` is deliberately absent: it folds to `for`, one of the most common English
   words, so "Yoga for beginners" was read as Swedish. `man` and `till` are
   English words too, and `med` collides with "med school". */
addWords("sv", 2, ["och", "att", "det", "ett", "inte", "som", "vad", "hur", "sma", "aven", "eller", "alltid", "aldrig", "efter", "mellan", "utan", "blev", "vara", "hade", "nagot", "nagon", "vilken", "vilket", "detta", "denna", "ocksa", "mycket", "bara", "varfor"]);
addWords("sv", 1, ["kan", "den", "har", "jag", "samt", "varit"]);
addWords("tr", 2, ["icin", "degil", "cok", "gibi", "olarak", "bunu", "daha"]);
addWords("tr", 1, ["bir", "ile", "ama", "olan", "her"]);
addWords("id", 2, ["yang", "untuk", "dengan", "tidak", "adalah", "kami", "saya"]);
addWords("id", 1, ["dan", "ini", "dari", "ada", "atau", "juga", "pada", "itu", "akan"]);

function fold(text: string): string {
  return text
    .replace(/['’]/g, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function scriptLanguage(text: string): string | null {
  const count = (pattern: RegExp) => text.match(pattern)?.length ?? 0;
  if (count(/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF]/g) >= 2) return "ar";
  if (count(/[\u0900-\u097F]/g) >= 2) return "hi";
  if (count(/[\uAC00-\uD7AF]/g) >= 2) return "ko";
  if (count(/[\u3040-\u30FF]/g) >= 2) return "ja";
  if (count(/[\u0400-\u04FF]/g) >= 2) return "ru";
  if (count(/[\u4E00-\u9FFF]/g) >= 2) return "zh";
  return null;
}

function letterScores(text: string, scores: Map<string, number>) {
  const add = (lang: string, points: number) => scores.set(lang, (scores.get(lang) ?? 0) + points);
  if (/[àùûîœæ]/i.test(text)) add("fr", 2);
  /* `é` was missing from the French set, so a French title whose only mark is an
     accent went unread — "Publicité Facebook - réussir malgré iOS14" scored
     nothing. Counted rather than tested, because one accent is a loanword and
     three carry the line. Three, not two: "Perché è così" is Italian, and two
     accented characters are exactly what a short Italian line gives. */
  const soft = (text.match(/[éèêëï]/gi) ?? []).length;
  if (soft >= 3) add("fr", 2);
  else if (soft >= 1) add("fr", 1);
  if (/ñ|¿|¡/i.test(text)) add("es", 3);
  if (/[ãõ]/i.test(text)) add("pt", 3);
  if (/[ąćęłńśźż]/i.test(text)) add("pl", 3);
  if (/ß/.test(text)) add("de", 3);
  /* `ä`/`ö` alone are not German: Swedish writes both. At the old weight of 2 a
     single umlaut won the vote by itself, so every Swedish title was stored as
     German — and the Swedish harvest, whose market language is `sv`, could never
     match. A hint now; a real German function word decides. */
  if (/[äö]/i.test(text)) add("de", 1);
  /* `å` is Swedish, but Danish and Norwegian write it too. A hint, never a vote. */
  if (/å/i.test(text)) add("sv", 1);
  if (/[ğış]/i.test(text)) add("tr", 3);
  if (/ü/i.test(text)) {
    add("de", 1);
    add("tr", 1);
  }
}

function winner(scores: Map<string, number>): string | null {
  let best: string | null = null;
  let bestScore = 0;
  let second = 0;
  for (const [lang, score] of scores) {
    if (score > bestScore) {
      second = bestScore;
      best = lang;
      bestScore = score;
    } else if (score > second) second = score;
  }
  if (!best || bestScore < 2 || bestScore <= second) return null;
  return best;
}

/**
 * Language of one title. A unique script is enough. Otherwise accents and
 * function words are scored, and a title counts only when one language leads.
 */
export function languageFromTitle(title: string): string | null {
  const text = title.trim();
  if (!text) return null;
  const script = scriptLanguage(text);
  if (script) return script;
  const scores = new Map<string, number>();
  letterScores(text, scores);
  for (const token of fold(text).split(/[^a-z]+/).filter((word) => word.length >= 3)) {
    for (const hit of WORDS.get(token) ?? []) {
      scores.set(hit.lang, (scores.get(hit.lang) ?? 0) + hit.points);
    }
  }
  return winner(scores);
}

export type SpokenVideo = {
  title: string;
  description?: string | null;
  /** Viewer comments. They do not decide the channel's language. */
  comments?: string[] | null;
  /** Comments the channel itself wrote. */
  creatorComments?: string[] | null;
  defaultLanguage?: string | null;
  defaultAudioLanguage?: string | null;
};

/** The creator's own blurb. Links and the gear list below it are left out. */
function descriptionText(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/https?:\/\/\S+/gi, " ").slice(0, 5000);
}

function majority(codes: Array<string | null>, minimum = 2): string | null {
  const counts = new Map<string, number>();
  for (const code of codes) {
    if (!code) continue;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  let tied = false;
  for (const [code, count] of counts) {
    if (count > bestCount) {
      best = code;
      bestCount = count;
      tied = false;
    } else if (count === bestCount) tied = true;
  }
  if (!best || tied || bestCount < minimum) return null;
  return best;
}

/** Language of one video: the title, then its description, then its comments. */
export function videoSpokenLanguage(video: SpokenVideo): string | null {
  return (
    languageFromTitle(video.title) ??
    languageFromTitle(descriptionText(video.description)) ??
    majority((video.comments ?? []).map((comment) => languageFromTitle(comment)))
  );
}

function languagesAtLeast(codes: Array<string | null>, minimum = 2): string[] {
  const counts = new Map<string, number>();
  for (const code of codes) {
    if (!code) continue;
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= minimum)
    .map(([code]) => code)
    .sort();
}

function spokenLanguageCounts(videos: SpokenVideo[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const video of videos) {
    const codes = [
      languageFromTitle(video.title),
      languageFromTitle(descriptionText(video.description)),
      ...(video.creatorComments ?? []).map((comment) => languageFromTitle(comment)),
    ];
    for (const code of codes) {
      if (!code) continue;
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Every language the channel publishes in.
 * One text is enough, including a second language. Viewer comments are not used.
 */
export function channelSpokenLanguages(videos: SpokenVideo[]): string[] {
  return [...spokenLanguageCounts(videos).keys()].sort();
}

/**
 * A found language is final. A long sample that found nothing is final too.
 *
 * `exhausted` says the reader had every upload the channel has (a channel with
 * fewer than 12 videos can never reach the long-sample bar): there is no more
 * text to ask for, so a read that found nothing is settled instead of being
 * held and re-read forever.
 */
export function channelLanguageRead(
  videos: SpokenVideo[],
  options?: { exhausted?: boolean },
): { language: string | null; conclusive: boolean } {
  let examined = 0;
  for (const video of videos) {
    if (video.title.trim()) examined += 1;
    if (descriptionText(video.description).trim()) examined += 1;
  }
  const language = channelSpokenLanguage(videos);
  return {
    language,
    conclusive: Boolean(language) || examined >= 12 || options?.exhausted === true,
  };
}

/** Languages joined for storage (`en,fr`). Null when none were confirmed. */
export function channelSpokenLanguage(videos: SpokenVideo[]): string | null {
  const codes = channelSpokenLanguages(videos);
  return codes.length > 0 ? codes.join(",") : null;
}

/** True when a stored list (`fr` or `en,fr`) contains one requested code. */
export function storedLanguageCovers(stored: string | null | undefined, requested: string[]): boolean {
  if (!stored) return false;
  const have = stored
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((code) => code.length === 2);
  return have.some((code) => requested.includes(code));
}
