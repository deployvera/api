import Redis from "redis";
import dotenv from "dotenv";

dotenv.config();

const redisClient = Redis.createClient({
  socket: {
    host: process.env.REDIS_HOST,
    port: process.env.REDIS_PORT
  },
  password: process.env.REDIS_PASSWORD,
  database: process.env.REDIS_DB
});

redisClient.on("error", (err) => console.log("Redis Client Error", err));

await redisClient.connect();

export default redisClient;