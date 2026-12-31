/**
 * The words dictation should spell the user's way. Each is one line of the `vocabularyHints`
 * setting: the word alone, or "word: what it is".
 */
export interface DictationWord {
  readonly term: string;
  /** What the word names, for a model to tell it from words that sound the same. */
  readonly meaning: string;
}

const SEPARATOR = /:\s+/;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const wordKey = (term: string) => term.normalize("NFC").toLocaleLowerCase();

export function parseDictationWord(line: string): DictationWord {
  const [term = "", ...meaning] = line.split(SEPARATOR);
  return { term: oneLine(term), meaning: oneLine(meaning.join(": ")) };
}

export const parseDictationWords = (lines: ReadonlyArray<string>): DictationWord[] =>
  lines.map(parseDictationWord).filter(({ term }) => term.length > 0);

export function formatDictationWord({ term, meaning }: DictationWord): string {
  const word = oneLine(term).replace(SEPARATOR, " ");
  return oneLine(meaning) ? `${word}: ${oneLine(meaning)}` : word;
}

/** `lines` with `word` in them once: a word already there takes the new spelling and meaning. */
export function addDictationWord(lines: ReadonlyArray<string>, word: DictationWord): string[] {
  const key = wordKey(oneLine(word.term));
  const known = lines.find((line) => wordKey(parseDictationWord(line).term) === key);
  const meaning = word.meaning || (known === undefined ? "" : parseDictationWord(known).meaning);
  const line = formatDictationWord({ term: word.term, meaning });
  return known === undefined
    ? [...lines, line]
    : lines.map((existing) => (existing === known ? line : existing));
}

/** The word as heard, without what spelling alone changes. "ñ" is a letter of its own. */
export const soundKey = (text: string) =>
  text
    .normalize("NFD")
    .replace(/(n)\u0303/giu, "ñ")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLocaleLowerCase();

/** Whether one could be the other misheard: at most half of the letters differ. */
export function isHeardAlike(left: string, right: string): boolean {
  const from = soundKey(left);
  const to = soundKey(right);
  let previous = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (let row = 1; row <= from.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= to.length; column += 1) {
      current.push(
        Math.min(
          previous[column]! + 1,
          current[column - 1]! + 1,
          previous[column - 1]! + (from[row - 1] === to[column - 1] ? 0 : 1),
        ),
      );
    }
    previous = current;
  }
  return previous[to.length]! * 2 <= Math.max(from.length, to.length);
}

/** The user's word that `heard` is, but for capitals, accents and spaces. */
export function findDictationWord(
  words: ReadonlyArray<DictationWord>,
  heard: string,
): DictationWord | undefined {
  const key = soundKey(heard);
  return words.find(({ term }) => soundKey(term) === key);
}

const WORD = /[\p{L}\p{M}\p{N}]+/gu;
/** Not "C++" or ".NET": without the signs they are other words. */
const ONLY_WORDS = /^[\p{L}\p{M}\p{N} -]+$/u;

/** How many letters precede each place where `separator` parts `text`. */
function breaksOf(text: string, separator: RegExp): number[] {
  let letters = 0;
  return text.split(separator).map((part) => (letters += soundKey(part).length));
}
/** Between words, and inside "ArchLinux" or "GPT4". */
const TERM_BREAK = /[\s-]+|(?<=\p{Ll})(?=\p{Lu})|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u;

/** Whether words said apart are the term's own parts: "a Na Paz" is not "Ana Paz". */
function isSaidInParts(said: string, term: string): boolean {
  const parts = breaksOf(term, TERM_BREAK);
  return breaksOf(said, /[\s-]+/).every((letters) => parts.includes(letters));
}

/** Joined to more by a sign, as in "nimbus-api", "@nimbus" or "./nimbus": another name. */
const isPartOfName = (text: string, start: number, end: number) =>
  /(?:(?:^|[\s\p{L}\p{N}])[-.]|[_/@#$~\\])$/u.test(text.slice(0, start)) ||
  /^[-_./@\\][\p{L}\p{N}]/u.test(text.slice(end));

/** Writes the user's words their way where `text` has them with other capitals, accents or spaces. */
export function spellDictationWords(text: string, words: ReadonlyArray<DictationWord>): string {
  const terms = words.map(({ term }) => term).filter((term) => ONLY_WORDS.test(term));
  const spelling = new Map(terms.map((term) => [soundKey(term), term]));
  const longest = Math.max(0, ...terms.map((term) => term.match(WORD)?.length ?? 0));
  const heard = [...text.matchAll(WORD)].map(({ 0: word, index }) => ({
    start: index,
    end: index + word.length,
  }));
  let spelled = "";
  let copied = 0;
  for (let first = 0; first < heard.length; first += 1) {
    // One more than the term has: "Arch Linux" may be heard for "ArchLinux".
    for (let last = Math.min(first + longest, heard.length - 1); last >= first; last -= 1) {
      const { start } = heard[first]!;
      const { end } = heard[last]!;
      const said = text.slice(start, end);
      const term = ONLY_WORDS.test(said) ? spelling.get(soundKey(said)) : undefined;
      if (term === undefined || !isSaidInParts(said, term) || isPartOfName(text, start, end)) {
        continue;
      }
      spelled += text.slice(copied, start) + term;
      copied = end;
      first = last;
      break;
    }
  }
  return spelled + text.slice(copied);
}
