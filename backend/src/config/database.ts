import mongoose from "mongoose";
import { env } from "./env";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const isDbConnected = (): boolean => mongoose.connection.readyState === 1;

/**
 * Connect, retrying until it works. Mongoose reconnects by itself after a drop,
 * but not when the very first connection fails.
 */
export const connectDatabase = async (): Promise<void> => {
  for (let delay = 1000; ; delay = Math.min(delay * 2, 30_000)) {
    try {
      await mongoose.connect(env.MONGODB_URI, {
        serverSelectionTimeoutMS: 10_000,
        connectTimeoutMS: 10_000
      });
      console.log("✅ Connected to MongoDB");
      return;
    } catch (error) {
      console.error(`⚠️  MongoDB connection failed, retrying in ${delay / 1000}s:`, (error as Error).message);
      await sleep(delay);
    }
  }
};

/** Wait for the connection, so requests that wake a sleeping server still succeed. */
export const waitForDb = async (timeoutMs: number): Promise<boolean> => {
  const giveUpAt = Date.now() + timeoutMs;
  while (!isDbConnected() && Date.now() < giveUpAt) await sleep(200);
  return isDbConnected();
};
