import { createHash } from "crypto";
import { AnchorProvider, Idl, Program, Wallet } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import idl from "../idl/veri_bounty.json";
import { env } from "../config/env";

export const PROGRAM_ID = new PublicKey(idl.address);
/** Must match `TRUSTED_AUDITOR` in programs/veri_bounty/src/lib.rs. */
const TRUSTED_AUDITOR = "DeK9xfzLNwzbqXDwfC9LP3YmJ1cpqguJ74wjKWciYUAF";

type AnchorEnum = Record<string, Record<string, never>>;

export interface ChainBounty {
  submitter: PublicKey;
  factChecker: PublicKey;
  submittedVerdict: boolean | null;
  evidenceIpfsHash: string;
  status: AnchorEnum;
}

export interface ChainRound {
  bounty: PublicKey;
  approvals: number;
  rejections: number;
  status: AnchorEnum;
}

export interface ChainVote {
  bounty: PublicKey;
  wallet: PublicKey;
  approve: boolean;
}

// ─── Auditor key ──────────────────────────────────────────────────────────────

const loadAuditor = (): Keypair | null => {
  if (!env.AUDITOR_KEYPAIR) return null;
  try {
    const keypair = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(env.AUDITOR_KEYPAIR)));
    if (keypair.publicKey.toBase58() !== TRUSTED_AUDITOR) throw new Error("not the program's trusted auditor");
    return keypair;
  } catch {
    // Never log the value or the parser's message: both can contain the key.
    console.error("⚠️  AUDITOR_KEYPAIR is not the auditor's keypair file contents. AI audits are disabled.");
    return null;
  }
};

const auditor = loadAuditor();
export const auditorReady = auditor !== null;

const connection = new Connection(env.SOLANA_RPC_URL, "confirmed");
const provider = new AnchorProvider(connection, new Wallet(auditor ?? Keypair.generate()), { commitment: "confirmed" });
const program = new Program(idl as Idl, provider);
// The IDL is loaded as JSON, so account names are only known at runtime.
const accounts = program.account as Record<string, any>;

// ─── Addresses ────────────────────────────────────────────────────────────────

const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
const seed = (text: string) => Buffer.from(text);

export interface ClaimIdentity {
  submitterWallet: string;
  claimText: string;
  description: string;
  category: string;
  tags: string[];
  createdAt: number;
}

/**
 * The bounty address a claim must have. The on-chain bounty id is a hash of the
 * claim's text, so text that was changed gives a different address.
 * Keep in sync with `claimBountyId` in app/src/lib/anchorClient.ts.
 */
export const claimBountyAddress = (c: ClaimIdentity): string => {
  const data = JSON.stringify(["veribounty:v1", c.submitterWallet, c.claimText, c.description, c.category, c.tags, c.createdAt]);
  const id = createHash("sha256").update(data, "utf8").digest().subarray(0, 8);
  return pda(seed("bounty"), new PublicKey(c.submitterWallet).toBuffer(), id).toBase58();
};

// ─── Reads ────────────────────────────────────────────────────────────────────

export const fetchBounty = (bounty: PublicKey): Promise<ChainBounty | null> => accounts.bounty.fetchNullable(bounty);

export const fetchRound = (bounty: PublicKey): Promise<ChainRound | null> =>
  accounts.round.fetchNullable(pda(seed("round"), bounty.toBuffer()));

export const fetchAllRounds = async (): Promise<ChainRound[]> =>
  (await accounts.round.all()).map((r: { account: ChainRound }) => r.account);

export const fetchVotes = async (bounty?: PublicKey): Promise<ChainVote[]> => {
  const filters = bounty ? [{ memcmp: { offset: 8, bytes: bounty.toBase58() } }] : [];
  return (await accounts.vote.all(filters)).map((v: { account: ChainVote }) => v.account);
};

// ─── Writes (auditor key) ─────────────────────────────────────────────────────

export const sendAudit = (bountyKey: PublicKey, bounty: ChainBounty, confirm: boolean): Promise<string> =>
  program.methods
    .auditRound(confirm)
    .accountsStrict({
      auditor: provider.wallet.publicKey,
      settlement: {
        bounty: bountyKey,
        round: pda(seed("round"), bountyKey.toBuffer()),
        escrowVault: pda(seed("escrow_vault"), bountyKey.toBuffer()),
        pool: pda(seed("validator_pool")),
        submitter: bounty.submitter,
        factChecker: bounty.factChecker,
        reputation: pda(seed("reputation"), bounty.factChecker.toBuffer()),
        systemProgram: SystemProgram.programId
      }
    })
    .rpc();

/** Settle every open vote of a settled round in one transaction. */
export const settleVotes = async (bounty: PublicKey, votes: ChainVote[]): Promise<void> => {
  if (votes.length === 0) return;
  const build = (v: ChainVote) =>
    program.methods.settleVote().accountsStrict({
      round: pda(seed("round"), bounty.toBuffer()),
      vote: pda(seed("vote"), bounty.toBuffer(), v.wallet.toBuffer()),
      validator: pda(seed("validator"), v.wallet.toBuffer()),
      wallet: v.wallet
    });
  const [first, ...rest] = votes;
  const others = await Promise.all(rest.map((v) => build(v).instruction()));
  await build(first).postInstructions(others).rpc();
};

