/** Operator-only report. Run in a private terminal with the backend's environment. */
import { readConfig } from './config.js';
import { connect } from './db.js';
import { Secrets } from './secrets.js';

const config = readConfig(process.env);
const db = connect(config.databaseUrl);
const secrets = new Secrets(config);
try {
  const { rows } = await db.query<{ answered_at: Date; rating: number; comment_sealed: string | null }>(
    'select answered_at,rating,comment_sealed from founding where answered_at is not null order by answered_at desc');
  for (const row of rows) {
    console.log(JSON.stringify({ at: row.answered_at, rating: row.rating, comment: row.comment_sealed ? secrets.open(row.comment_sealed) : '' }));
  }
} finally {
  await db.end();
}
