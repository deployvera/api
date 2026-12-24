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

async function main() {
  try {
    console.log('1/4: Checking for foreign keys referencing users(id)');
    const fks = await sql`
      SELECT conrelid::regclass::text AS table_name
      FROM pg_constraint
      WHERE confrelid = 'users'::regclass
        AND contype = 'f'
    `;

    if (fks.length > 0) {
      console.error('Found foreign key constraints referencing users(id):');
      for (const r of fks) console.error(' -', r.table_name);
      console.error('Migration aborted. Please drop or update these foreign keys manually or run a coordinated migration that updates referencing tables as well.');
      process.exit(1);
    }

    console.log('2/4: Ensuring pgcrypto extension');
    await sql`CREATE EXTENSION IF NOT EXISTS pgcrypto`;

    console.log('3/6: Dropping RLS policies that reference users.id');
    await sql`DROP POLICY IF EXISTS users_self_select ON users`;
    await sql`DROP POLICY IF EXISTS users_self_update ON users`;

    console.log('4/6: Converting users.id column to UUID (new UUIDs will be generated)');
    await sql.begin(async (tx) => {
      await tx`ALTER TABLE users ALTER COLUMN id DROP DEFAULT`;
      await tx`ALTER TABLE users ALTER COLUMN id TYPE uuid USING (gen_random_uuid())`;
      await tx`ALTER TABLE users ALTER COLUMN id SET DEFAULT gen_random_uuid()`;
    });

    console.log('5/6: Dropping auth/RLS helper functions that will be recreated');
    await sql`DROP FUNCTION IF EXISTS app_current_user_id() CASCADE`;
    await sql`DROP FUNCTION IF EXISTS auth_find_by_email(text) CASCADE`;
    await sql`DROP FUNCTION IF EXISTS auth_identity_exists(text, text, text) CASCADE`;
    await sql`DROP FUNCTION IF EXISTS auth_register(text, text, text, text, text, text, text, text, text, text, text, date, text, text, text) CASCADE`;
    await sql`DROP FUNCTION IF EXISTS auth_mark_verified(integer) CASCADE`;
    await sql`DROP FUNCTION IF EXISTS auth_mark_verified(uuid) CASCADE`;

    console.log('6/6: Re-applying RLS/functions from db/003_rls.sql');
    const fs = await import('fs');
    const path = './db/003_rls.sql';
    const sqlText = fs.readFileSync(path, 'utf8');
    // Execute file in a single command
    await sql.unsafe(sqlText);

    console.log('Completed.');
  } catch (err) {
    console.error('Error:', err.message || err);
    process.exit(1);
  } finally {
    await sql.end();
  }
}

main();
