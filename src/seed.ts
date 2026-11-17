import { loadConfig } from './config.js';
import { openDatabase } from './db.js';

// Example campaigns for local development and the test server. Sponsors and URLs are placeholders; the texts are
// Dutch, like real sponsors' in the Dutch pilot. Each message gives what
// its price per 1,000 views pays for (see src/free-plan.ts): at €1.50/GB and a 30% margin, €20 gives 9 MB.
const EXAMPLES = [
  { id: 'cmp_example_bikes', sponsor: 'Voorbeeld: fietsenmaker', creative_url: 'https://cdn.example.invalid/bikes.mp4', duration_sec: 15, category: 'retail', min_age: 0, cpm_cents: 2000 },
  { id: 'cmp_example_study', sponsor: 'Voorbeeld: studie-app', creative_url: 'https://cdn.example.invalid/study.mp4', duration_sec: 20, category: 'education', min_age: 0, cpm_cents: 3000 },
  { id: 'cmp_example_beer', sponsor: 'Voorbeeld: brouwerij (18+)', creative_url: 'https://cdn.example.invalid/beer.mp4', duration_sec: 15, category: 'alcohol', min_age: 18, cpm_cents: 2500 },
];

const config = loadConfig();
const db = openDatabase(config.databasePath);
const insert = db.prepare(
  'INSERT OR IGNORE INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age, cpm_cents) VALUES (?, ?, ?, ?, ?, ?, ?)',
);
for (const c of EXAMPLES) insert.run(c.id, c.sponsor, c.creative_url, c.duration_sec, c.category, c.min_age, c.cpm_cents);

// An example sponsored week: 1 GB at 1 Mbit/s for 7 days, €2.50 per member who joins.
db.prepare(
  `INSERT OR IGNORE INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age, kind, week_mb, week_price_cents)
   VALUES (?, ?, ?, ?, ?, ?, 'week', ?, ?)`,
).run('cmp_example_week', 'Voorbeeld: snackmerk', 'https://cdn.example.invalid/week.mp4', 20, 'food', 0, 1000, 250);
// An example poll: two questions, €0.50 per answer (233 MB per answer at €1.50/GB and a 30% margin).
db.prepare(
  `INSERT OR IGNORE INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age, kind, poll_price_cents, poll_questions)
   VALUES (?, ?, '', 6, ?, 0, 'poll', ?, ?)`,
).run(
  'cmp_example_poll',
  'Voorbeeld: snackmerk',
  'food',
  50,
  JSON.stringify([
    { text: 'Hoe ga je meestal naar school of je werk?', options: ['Fiets', 'Bus of trein', 'Lopend', 'Anders'] },
    { text: 'Welke snack vind je het lekkerst?', options: ['Fruit', 'Chips', 'Chocolade'] },
  ]),
);
db.close();
console.log(`Seeded ${EXAMPLES.length + 2} example campaigns into ${config.databasePath}`);
