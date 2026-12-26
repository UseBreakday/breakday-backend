import { connect, migrate } from './db.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is missing');
const db = connect(url);
const ran = await migrate(db);
console.log(ran.length ? `Ran ${ran.join(', ')}` : 'Already up to date');
await db.end();
