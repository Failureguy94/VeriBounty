import { app } from "./app";
import { connectDatabase } from "./config/database";
import { startSweeping } from "./services/auditRound";
import { env } from "./config/env";

const startServer = (): void => {
  // Start the HTTP server immediately; requests wait for the database (see app.ts)
  const server = app.listen(env.PORT, () => {
    console.log(`✅ Backend server running on port ${env.PORT}`);
  });

  void connectDatabase().then(startSweeping);

  // Graceful shutdown
  process.on("SIGTERM", () => { server.close(() => process.exit(0)); });
  process.on("SIGINT",  () => { server.close(() => process.exit(0)); });
};

startServer();

