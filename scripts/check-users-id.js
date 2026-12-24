import dotenv from 'dotenv';
import postgres from 'postgres';

dotenv.config();
const sql = postgres({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  user: process.env.DB_OWNER_USER || process.env.DB_USER,
  password: process.env.DB_OWNER_PASSWORD || process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

const info = await sql`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'id'`;
console.log(info);

const rows = await sql`SELECT id, email FROM users LIMIT 5`;
console.log(rows);
await sql.end();
