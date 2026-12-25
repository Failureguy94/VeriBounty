import { Router } from "express";
import { PublicKey } from "@solana/web3.js";
import { ClaimModel } from "../models/Claim";
import { validate } from "../middleware/validate";
import {
  bountyParamSchema,
  createClaimBodySchema
} from "../schemas/claimSchemas";
import { preScreenClaim } from "../services/preScreenClaim";
import { claimBountyAddress, fetchBounty } from "../services/solana";
import { env } from "../config/env";

export const claimRouter = Router();

const preScreenIfOnChain = async (bountyPDA: string, claimText: string): Promise<void> => {
  if (!(await fetchBounty(new PublicKey(bountyPDA)))) return;
  const preScreen = await preScreenClaim(claimText);
  await ClaimModel.updateOne({ bountyPDA }, { $set: { preScreen } });
};

claimRouter.post("/", validate({ body: createClaimBodySchema }), async (req, res, next) => {
  try {
    // The bounty's address is derived from this text, so nobody can attach
    // different text to someone else's bounty.
    if (claimBountyAddress(req.body) !== req.body.bountyPDA) {
      res.status(400).json({ message: "Claim text does not match the bounty address" });
      return;
    }

    const existing = await ClaimModel.findOne({ bountyPDA: req.body.bountyPDA });
    const claim = existing ?? (await ClaimModel.create(req.body));
    res.status(existing ? 200 : 201).json(claim);

    // The app posts a claim before its transaction, so the text can't be lost, and
    // again after. Pre-screening runs in the background, and only for bounties that
    // really exist, so junk posts can't use up the Gemini quota.
    if (env.GEMINI_API_KEY && !claim.preScreen) {
      preScreenIfOnChain(claim.bountyPDA, claim.claimText).catch((err: Error) =>
        console.warn("Pre-screening skipped:", err.message)
      );
    }
  } catch (error) {
    next(error);
  }
});

claimRouter.get("/", async (_req, res, next) => {
  try {
    const claims = await ClaimModel.find().sort({ createdAt: -1 });
    res.status(200).json(claims);
  } catch (error) {
    next(error);
  }
});

claimRouter.get("/:bountyPDA", validate({ params: bountyParamSchema }), async (req, res, next) => {
  try {
    const { bountyPDA } = req.params;
    const claim = await ClaimModel.findOne({ bountyPDA });

    if (!claim) {
      res.status(404).json({ message: "Claim not found" });
      return;
    }

    res.status(200).json(claim);
  } catch (error) {
    next(error);
  }
});
