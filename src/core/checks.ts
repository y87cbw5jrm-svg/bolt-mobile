import { randomInt } from 'node:crypto';
import type { Lang } from './messages.js';

/**
 * The check question BOLT puts into every poll, at a random place, new for every member and every poll.
 * Usually an instruction ("To show you're reading, pick Blue"); sometimes a simple logic question
 * ("What is 4 + 3?"). It has one right answer, which stays on the server: the phone gets only the
 * question and its choices. It's never counted in the results and never shown to the brand.
 */
export interface CheckQuestion {
  kind: 'instruction' | 'sum' | 'next_day' | 'biggest' | 'animal';
  text: string;
  options: string[];
  /** Index of the right choice. */
  answer: number;
}

/** A random whole number from 0 up to (not including) n. Unpredictable by default; tests can pass their own. */
export type Pick = (n: number) => number;
const securePick: Pick = (n) => randomInt(n);

const WORDS: [string, string][] = [
  ['Red', 'Rood'],
  ['Blue', 'Blauw'],
  ['Green', 'Groen'],
  ['Yellow', 'Geel'],
  ['Dog', 'Hond'],
  ['Cat', 'Kat'],
  ['Apple', 'Appel'],
  ['Banana', 'Banaan'],
  ['Bike', 'Fiets'],
  ['Train', 'Trein'],
];
const DAYS: Record<Lang, string[]> = {
  en: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
  nl: ['maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag', 'zondag'],
};
const ANIMALS: [string, string][] = [
  ['Dog', 'Hond'],
  ['Horse', 'Paard'],
  ['Cat', 'Kat'],
  ['Rabbit', 'Konijn'],
  ['Cow', 'Koe'],
];
const THINGS: [string, string][] = [
  ['Chair', 'Stoel'],
  ['Spoon', 'Lepel'],
  ['Car', 'Auto'],
  ['Lamp', 'Lamp'],
  ['Book', 'Boek'],
  ['Table', 'Tafel'],
];

const word = (pair: [string, string], lang: Lang) => (lang === 'nl' ? pair[1] : pair[0]);
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** `count` different items from `list`, in random order. */
function sample<T>(list: T[], count: number, pick: Pick): T[] {
  const pool = [...list];
  const out: T[] = [];
  while (out.length < count && pool.length) out.push(pool.splice(pick(pool.length), 1)[0]!);
  return out;
}

/** The right choice and some wrong ones, shuffled. */
function choices(right: string, wrong: string[], pick: Pick): { options: string[]; answer: number } {
  const options = sample([right, ...wrong], wrong.length + 1, pick);
  return { options, answer: options.indexOf(right) };
}

function instruction(lang: Lang, pick: Pick): CheckQuestion {
  const words = sample(WORDS, 4, pick).map((w) => word(w, lang));
  const target = words[pick(words.length)]!;
  return {
    kind: 'instruction',
    text: lang === 'nl' ? `Laat zien dat je de vragen leest en kies "${target}".` : `To show you're reading, pick "${target}".`,
    options: words,
    answer: words.indexOf(target),
  };
}

const LOGIC: ((lang: Lang, pick: Pick) => CheckQuestion)[] = [
  (lang, pick) => {
    const a = 2 + pick(8);
    const b = 2 + pick(8);
    const sum = a + b;
    const wrong = sample([sum - 2, sum - 1, sum + 1, sum + 2], 3, pick).map(String);
    return { kind: 'sum', text: lang === 'nl' ? `Hoeveel is ${a} + ${b}?` : `What is ${a} + ${b}?`, ...choices(String(sum), wrong, pick) };
  },
  (lang, pick) => {
    const days = DAYS[lang];
    const i = pick(7);
    const right = days[(i + 1) % 7]!;
    const wrong = sample(days.filter((d) => d !== right), 3, pick);
    return {
      kind: 'next_day',
      text: lang === 'nl' ? `Welke dag komt na ${days[i]}?` : `Which day comes after ${days[i]}?`,
      ...choices(capital(right), wrong.map(capital), pick),
    };
  },
  (lang, pick) => {
    const numbers = sample(Array.from({ length: 98 }, (_, n) => n + 2), 4, pick);
    const biggest = Math.max(...numbers);
    return {
      kind: 'biggest',
      text: lang === 'nl' ? 'Welk getal is het grootst?' : 'Which number is the biggest?',
      options: numbers.map(String),
      answer: numbers.indexOf(biggest),
    };
  },
  (lang, pick) => {
    const animal = word(ANIMALS[pick(ANIMALS.length)]!, lang);
    const things = sample(THINGS, 3, pick).map((t) => word(t, lang));
    return { kind: 'animal', text: lang === 'nl' ? 'Welke hiervan is een dier?' : 'Which of these is an animal?', ...choices(animal, things, pick) };
  },
];

/** A new check question: a logic question `logicPercent`% of the time, otherwise an instruction. */
export function makeCheck(lang: Lang, logicPercent: number, pick: Pick = securePick): CheckQuestion {
  if (pick(100) < logicPercent) return LOGIC[pick(LOGIC.length)]!(lang, pick);
  return instruction(lang, pick);
}
