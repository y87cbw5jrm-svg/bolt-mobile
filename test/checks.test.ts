import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { makeCheck, type CheckQuestion, type Pick } from '../src/core/checks.js';

/** The same "random" numbers every run, so a failure can be repeated. */
function seeded(seed: number): Pick {
  let x = seed >>> 0 || 1;
  return (n) => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) % n;
  };
}

const DAYS = {
  en: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
  nl: ['maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag', 'zondag'],
};

/** Works the right answer out from the question itself, the way a member reading it would. */
function solve(q: CheckQuestion, lang: 'en' | 'nl'): string {
  switch (q.kind) {
    case 'instruction':
      return /"(.+)"/.exec(q.text)![1]!;
    case 'sum': {
      const [a, b] = q.text.match(/\d+/g)!.map(Number);
      return String(a! + b!);
    }
    case 'next_day': {
      const day = DAYS[lang].find((d) => q.text.includes(` ${d}?`))!;
      const next = DAYS[lang][(DAYS[lang].indexOf(day) + 1) % 7]!;
      return next.charAt(0).toUpperCase() + next.slice(1);
    }
    case 'biggest':
      return String(Math.max(...q.options.map(Number)));
    case 'animal':
      return q.options.find((o) => ['Dog', 'Horse', 'Cat', 'Rabbit', 'Cow', 'Hond', 'Paard', 'Kat', 'Konijn', 'Koe'].includes(o))!;
  }
}

describe('check questions', () => {
  it('always have one right answer among different choices, in English and Dutch', () => {
    const kinds = new Set<string>();
    for (const lang of ['en', 'nl'] as const) {
      const pick = seeded(lang === 'en' ? 7 : 11);
      for (let i = 0; i < 2000; i++) {
        const q = makeCheck(lang, 50, pick);
        kinds.add(q.kind);
        assert.ok(q.options.length >= 3 && q.options.length <= 4, q.text);
        assert.equal(new Set(q.options).size, q.options.length, `choices differ: ${q.text} ${q.options.join(', ')}`);
        assert.ok(q.answer >= 0 && q.answer < q.options.length);
        assert.equal(q.options[q.answer], solve(q, lang), `${q.text} → ${q.options.join(', ')}`);
        assert.equal(q.options.filter((o) => o === solve(q, lang)).length, 1, 'exactly one right choice');
      }
    }
    assert.deepEqual([...kinds].sort(), ['animal', 'biggest', 'instruction', 'next_day', 'sum']);
  });

  it('is a logic question about as often as set, and an instruction otherwise', () => {
    const pick = seeded(3);
    const logic = (percent: number) => Array.from({ length: 1000 }, () => makeCheck('en', percent, pick)).filter((q) => q.kind !== 'instruction').length;
    assert.equal(logic(0), 0);
    assert.equal(logic(100), 1000);
    const some = logic(30);
    assert.ok(some > 230 && some < 370, `about 30%: ${some}`);
  });

  it('puts the right answer anywhere among the choices', () => {
    const pick = seeded(5);
    const places = new Set(Array.from({ length: 200 }, () => makeCheck('en', 100, pick).answer));
    assert.deepEqual([...places].sort(), [0, 1, 2, 3]);
  });
});
