import { loadConfig } from './config.js';
import { openDatabase } from './db.js';

// Example campaigns for local development. Sponsors and URLs are placeholders.
const EXAMPLES = [
  { id: 'cmp_example_bikes', sponsor: 'Example sponsor: bike repair', creative_url: 'https://cdn.example.invalid/bikes.mp4', duration_sec: 15, category: 'retail', min_age: 0 },
  { id: 'cmp_example_study', sponsor: 'Example sponsor: study app', creative_url: 'https://cdn.example.invalid/study.mp4', duration_sec: 20, category: 'education', min_age: 0 },
  { id: 'cmp_example_beer', sponsor: 'Example sponsor: brewery (18+)', creative_url: 'https://cdn.example.invalid/beer.mp4', duration_sec: 15, category: 'alcohol', min_age: 18 },
];

const config = loadConfig();
const db = openDatabase(config.databasePath);
const insert = db.prepare(
  'INSERT OR IGNORE INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age) VALUES (?, ?, ?, ?, ?, ?)',
);
for (const c of EXAMPLES) insert.run(c.id, c.sponsor, c.creative_url, c.duration_sec, c.category, c.min_age);

// An example sponsored month: 5 GB at full speed for 30 days, €3 per member who joins.
db.prepare(
  `INSERT OR IGNORE INTO campaigns (id, sponsor, creative_url, duration_sec, category, min_age, kind, month_mb, month_price_cents)
   VALUES (?, ?, ?, ?, ?, ?, 'month', ?, ?)`,
).run('cmp_example_month', 'Example sponsor: snack brand', 'https://cdn.example.invalid/month.mp4', 20, 'food', 0, 5000, 300);
db.close();
console.log(`Seeded ${EXAMPLES.length + 1} example campaigns into ${config.databasePath}`);
