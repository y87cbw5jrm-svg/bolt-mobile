import { loadConfig } from './config.js';
import { openDatabase } from './db.js';

// Example campaigns for local development. Sponsors and URLs are placeholders. Each message gives what
// its price per 1,000 views pays for (see src/free-plan.ts): at €1.50/GB and a 30% margin, €20 gives 9 MB.
const EXAMPLES = [
  { id: 'cmp_example_bikes', sponsor: 'Example sponsor: bike repair', creative_url: 'https://cdn.example.invalid/bikes.mp4', duration_sec: 15, category: 'retail', min_age: 0, cpm_cents: 2000 },
  { id: 'cmp_example_study', sponsor: 'Example sponsor: study app', creative_url: 'https://cdn.example.invalid/study.mp4', duration_sec: 20, category: 'education', min_age: 0, cpm_cents: 3000 },
  { id: 'cmp_example_beer', sponsor: 'Example sponsor: brewery (18+)', creative_url: 'https://cdn.example.invalid/beer.mp4', duration_sec: 15, category: 'alcohol', min_age: 18, cpm_cents: 2500 },
];

const config = loadConfig();
const db = openDatabase(config.databasePath);
const insert = db.prepare(
  'INSERT OR IGNORE INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age, cpm_cents) VALUES (?, ?, ?, ?, ?, ?, ?)',
);
for (const c of EXAMPLES) insert.run(c.id, c.sponsor, c.creative_url, c.duration_sec, c.category, c.min_age, c.cpm_cents);

// An example sponsored month: 2 GB at full speed for 30 days, €5 per member who joins.
db.prepare(
  `INSERT OR IGNORE INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age, kind, month_mb, month_price_cents)
   VALUES (?, ?, ?, ?, ?, ?, 'month', ?, ?)`,
).run('cmp_example_month', 'Example sponsor: snack brand', 'https://cdn.example.invalid/month.mp4', 20, 'food', 0, 2000, 500);
// An example poll: two questions, €0.50 per answer (233 MB per answer at €1.50/GB and a 30% margin).
db.prepare(
  `INSERT OR IGNORE INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age, kind, poll_price_cents, poll_questions)
   VALUES (?, ?, '', 6, ?, 0, 'poll', ?, ?)`,
).run(
  'cmp_example_poll',
  'Example sponsor: snack brand',
  'food',
  50,
  JSON.stringify([
    { text: 'How do you get to school or work?', options: ['Bike', 'Bus or train', 'Walk', 'Other'] },
    { text: 'Which snack do you like most?', options: ['Fruit', 'Crisps', 'Chocolate'] },
  ]),
);
db.close();
console.log(`Seeded ${EXAMPLES.length + 2} example campaigns into ${config.databasePath}`);
