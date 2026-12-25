import cors from "cors";
import express from "express";
import { claimRouter } from "./routes/claimRoutes";
import { evidenceRouter } from "./routes/evidenceRoutes";
import { auditRouter } from "./routes/auditRoutes";
import { errorHandler } from "./middleware/errorHandler";
import { env } from "./config/env";
import { isDbConnected, waitForDb } from "./config/database";

export const app = express();

// Browsers send Origin without a trailing slash, so normalise configured values.
const allowedOrigins = env.CORS_ORIGIN.split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);
app.use(cors({ origin: env.NODE_ENV === "development" ? true : allowedOrigins }));
app.use(express.json({ limit: "50kb" }));

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok", db: isDbConnected() });
});

// The request that wakes a sleeping server arrives before MongoDB is connected,
// so wait for it. Answer 503 only if it is really down.
const requireDb: express.RequestHandler = async (_req, res, next) => {
  if (!(await waitForDb(20_000))) {
    res.status(503).json({ message: "Database unavailable" });
    return;
  }
  next();
};

app.use("/claims", requireDb, claimRouter);
app.use("/evidence", requireDb, evidenceRouter);
app.use("/audit", requireDb, auditRouter);

app.use((_req, res) => {
  res.status(404).json({ message: "Route not found" });
});

app.use(errorHandler);
