import { Router } from "express";
import { AuditModel } from "../models/Audit";
import { validate } from "../middleware/validate";
import { bountyParamSchema } from "../schemas/claimSchemas";
import { processRound } from "../services/auditRound";
import { auditorReady } from "../services/solana";

export const auditRouter = Router();

// The AI's opinion on a bounty, or null if there is none yet
auditRouter.get("/:bountyPDA", validate({ params: bountyParamSchema }), async (req, res, next) => {
  try {
    const audit = await AuditModel.findOne({ bountyPDA: req.params.bountyPDA, decision: { $exists: true } });
    res.status(200).json(audit);
  } catch (error) {
    next(error);
  }
});

// Nudge the review along. Runs in the background; the client polls the chain.
auditRouter.post("/:bountyPDA", validate({ params: bountyParamSchema }), (req, res) => {
  if (!auditorReady) {
    res.status(503).json({ message: "The AI auditor is not configured" });
    return;
  }
  processRound(req.params.bountyPDA).catch((error: Error) => console.error("Review failed:", error.message));
  res.status(202).json({ message: "Review started" });
});
