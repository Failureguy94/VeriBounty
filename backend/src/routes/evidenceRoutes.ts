import { Router } from "express";
import { PublicKey } from "@solana/web3.js";
import { EvidenceModel } from "../models/Evidence";
import { validate } from "../middleware/validate";
import { bountyParamSchema } from "../schemas/claimSchemas";
import { fetchBounty } from "../services/solana";

export const evidenceRouter = Router();

// Log a verdict's evidence. Everything is read from the chain, so callers can't
// make up evidence or a fact-checker.
evidenceRouter.post("/", validate({ body: bountyParamSchema }), async (req, res, next) => {
  try {
    const { bountyPDA } = req.body as { bountyPDA: string };
    const bounty = await fetchBounty(new PublicKey(bountyPDA));
    if (!bounty || bounty.submittedVerdict === null) {
      res.status(409).json({ message: "This bounty has no verdict on-chain" });
      return;
    }

    const text = bounty.evidenceIpfsHash.trim() || "No evidence given";
    const evidence = await EvidenceModel.findOneAndUpdate(
      { bountyPDA, factCheckerWallet: bounty.factChecker.toBase58() },
      {
        $setOnInsert: {
          evidenceText: text,
          ipfsHash: text,
          sourceURLs: /^https?:\/\/\S+$/i.test(text) ? [text] : [],
          verdict: bounty.submittedVerdict,
          createdAt: new Date()
        }
      },
      { upsert: true, new: true }
    );
    res.status(200).json(evidence);
  } catch (error) {
    next(error);
  }
});

// Get all evidence (for bulk loading in frontend)
evidenceRouter.get("/", async (_req, res, next) => {
  try {
    res.status(200).json(await EvidenceModel.find().sort({ createdAt: -1 }));
  } catch (error) {
    next(error);
  }
});

// Get evidence by bountyPDA
evidenceRouter.get("/:bountyPDA", validate({ params: bountyParamSchema }), async (req, res, next) => {
  try {
    res.status(200).json(await EvidenceModel.find({ bountyPDA: req.params.bountyPDA }).sort({ createdAt: -1 }));
  } catch (error) {
    next(error);
  }
});
