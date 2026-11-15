import postgres from "postgres";
import dotenv from "dotenv";
import { databaseSslOptions } from "./database-ssl.js";
import { databasePoolOptions } from "./database-pool.js";

dotenv.config();

const sql = postgres({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  ssl: databaseSslOptions(),
  ...databasePoolOptions(),
});

export default sql;
