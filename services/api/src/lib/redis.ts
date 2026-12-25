import { Redis } from "ioredis";
import { config } from "./config/env.js";
import { childLogger } from "./observability/pino-logger.js";

const log = childLogger({ component: "redis" });

const redis = new Redis(config.REDIS_URL || "redis://localhost:6379");

redis.on("error", (err: Error) => {
  log.error({ err }, "Redis connection error");
});

export async function testConnection(): Promise<void> {
  const result = await redis.ping();
  if (result !== "PONG") {
    throw new Error(`Redis ping returned: ${result}`);
  }
}

export default redis;
