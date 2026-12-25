import { z } from "zod";
import { bountyPDASchema, walletSchema } from "./common";

export const createClaimBodySchema = z.object({
  claimText:       z.string().trim().min(1, "claimText is required").max(5000),
  description:     z.string().trim().max(5000).default(""),
  category:        z.string().trim().max(100).default("Other"),
  tags:            z.array(z.string().trim().max(50)).max(20).default([]),
  submitterWallet: walletSchema,
  solAmount:       z.coerce.number().positive("solAmount must be greater than 0"),
  // Milliseconds. Part of the hash behind the bounty address.
  createdAt:       z.number().int().positive(),
  bountyPDA:       bountyPDASchema
});

export const bountyParamSchema = z.object({
  bountyPDA: bountyPDASchema
});
