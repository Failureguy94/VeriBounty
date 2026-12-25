import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required").default("mongodb://localhost:27017/veribounty"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().min(1).default("gemini-2.5-flash"),
  // The auditor needs Google Search, which Google's free tier doesn't offer on every model.
  GEMINI_AUDIT_MODEL: z.string().min(1).default("gemini-2.5-flash-lite"),
  SOLANA_RPC_URL: z.string().url().default("https://api.devnet.solana.com"),
  // Contents of the auditor's keypair file. Without it, reviews wait for the resolver.
  AUDITOR_KEYPAIR: z.string().optional(),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
