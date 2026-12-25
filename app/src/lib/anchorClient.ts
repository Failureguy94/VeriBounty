/**
 * anchorClient.ts
 * ───────────────
 * On-chain client for the VeriBounty Anchor program.
 */

import {
  Program,
  AnchorProvider,
  setProvider,
  BN,
  web3,
  Idl,
} from '@coral-xyz/anchor';
import {
  Connection,
  PublicKey,
  clusterApiUrl,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import type { AnchorWallet } from '@solana/wallet-adapter-react';
import IDL_JSON from './veri_bounty_idl.json';

// ─── Constants ────────────────────────────────────────────────────────────────

export const PROGRAM_ID = new PublicKey(
  import.meta.env.VITE_PROGRAM_ID ?? IDL_JSON.address
);

export const DEVNET_ENDPOINT = import.meta.env.VITE_SOLANA_RPC_URL ?? clusterApiUrl('devnet');

/** Decides escalated bounties. Must match `TRUSTED_RESOLVER` in programs/veri_bounty/src/lib.rs. */
export const TRUSTED_RESOLVER = new PublicKey(
  import.meta.env.VITE_RESOLVER_PUBKEY ?? 'GFEJ3s8AmahS1SPCsrSAetSc2e8VYAGXfVTJcxF45nKE'
);

const SEED_BOUNTY      = Buffer.from('bounty');
const SEED_ESCROW      = Buffer.from('escrow_vault');
const SEED_REPUTATION  = Buffer.from('reputation');
const SEED_VALIDATOR   = Buffer.from('validator');
const SEED_POOL        = Buffer.from('validator_pool');
const SEED_ROUND       = Buffer.from('round');
const SEED_VOTE        = Buffer.from('vote');

// These mirror the constants in lib.rs.
export const MIN_VALIDATOR_STAKE_SOL = 1;
export const VOTE_PENALTY_SOL = 0.25;
export const VOTES_REQUIRED = 3;
export const REVIEW_FEE = 0.05;

// ─── On-chain account shape (mirrors lib.rs) ──────────────────────────────────

export type OnChainBountyStatus =
  | { open: Record<string, never> }
  | { claimed: Record<string, never> }
  | { verdictSubmitted: Record<string, never> }
  | { resolved: Record<string, never> };

export type OnChainResolution =
  | { accepted: Record<string, never> }
  | { rejected: Record<string, never> };

export interface OnChainBounty {
  publicKey: PublicKey;
  account: {
    submitter: PublicKey;
    bountyId: BN;
    stakeLamports: BN;
    factChecker: PublicKey;
    submittedVerdict: boolean | null;
    evidenceIpfsHash: string;
    status: OnChainBountyStatus;
    resolution: OnChainResolution | null;
    bump: number;
    vaultBump: number;
  };
}

export interface OnChainRound {
  bounty: PublicKey;
  approvals: number;
  rejections: number;
  deadline: BN;
  status:
    | { voting: Record<string, never> }
    | { awaitingAudit: Record<string, never> }
    | { escalated: Record<string, never> }
    | { settled: Record<string, never> };
  accepted: boolean | null;
  feeLamports: BN;
  rewardPerWinner: BN;
}

export interface OnChainVote {
  bounty: PublicKey;
  wallet: PublicKey;
  approve: boolean;
}

export interface OnChainValidator {
  wallet: PublicKey;
  stake: BN;
  locked: BN;
  earned: BN;
  slashed: BN;
  correct: BN;
  wrong: BN;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Build a read-only provider (no wallet needed) for fetching accounts. */
export function getReadonlyProvider(): AnchorProvider {
  const conn = new Connection(DEVNET_ENDPOINT, 'confirmed');
  // Anchor requires a wallet-like object even for reads; use a dummy.
  const dummyWallet = {
    publicKey: PublicKey.default,
    signTransaction: async (tx: web3.Transaction) => tx,
    signAllTransactions: async (txs: web3.Transaction[]) => txs,
  };
  return new AnchorProvider(conn, dummyWallet as AnchorWallet, {
    commitment: 'confirmed',
  });
}

/** Build a signing provider from a connected wallet. */
export function getSigningProvider(wallet: AnchorWallet): AnchorProvider {
  const conn = new Connection(DEVNET_ENDPOINT, 'confirmed');
  return new AnchorProvider(conn, wallet, { commitment: 'confirmed' });
}

function getProgram(provider: AnchorProvider): Program {
  setProvider(provider);
  return new Program(IDL_JSON as Idl, provider);
}

// ─── PDA derivation helpers ───────────────────────────────────────────────────

export async function deriveBountyPda(
  submitter: PublicKey,
  bountyId: BN
): Promise<[PublicKey, number]> {
  const idBuf = Buffer.alloc(8);
  idBuf.writeBigUInt64LE(BigInt(bountyId.toString()));
  return PublicKey.findProgramAddressSync(
    [SEED_BOUNTY, submitter.toBuffer(), idBuf],
    PROGRAM_ID
  );
}

export async function deriveEscrowPda(
  bountyPda: PublicKey
): Promise<[PublicKey, number]> {
  return PublicKey.findProgramAddressSync(
    [SEED_ESCROW, bountyPda.toBuffer()],
    PROGRAM_ID
  );
}

export function deriveReputationPda(
  factChecker: PublicKey
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_REPUTATION, factChecker.toBuffer()],
    PROGRAM_ID
  );
}

const derive = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
const poolPda = () => derive(SEED_POOL);
const validatorPda = (wallet: PublicKey) => derive(SEED_VALIDATOR, wallet.toBuffer());
const roundPda = (bounty: PublicKey) => derive(SEED_ROUND, bounty.toBuffer());
const votePda = (bounty: PublicKey, wallet: PublicKey) => derive(SEED_VOTE, bounty.toBuffer(), wallet.toBuffer());

export interface ClaimIdentity {
  submitterWallet: string;
  claimText: string;
  description: string;
  category: string;
  tags: string[];
  createdAt: number;
}

/**
 * The on-chain bounty id is a hash of the claim's text, so the text shown for a
 * bounty can always be checked against its address.
 * Keep in sync with `claimBountyAddress` in backend/src/services/solana.ts.
 */
export async function claimBountyId(c: ClaimIdentity): Promise<BN> {
  const data = JSON.stringify(['veribounty:v1', c.submitterWallet, c.claimText, c.description, c.category, c.tags, c.createdAt]);
  const hash = await window.crypto.subtle.digest('SHA-256', Uint8Array.from(new TextEncoder().encode(data)));
  return new BN(new Uint8Array(hash).slice(0, 8), 'le');
}

// ─── Status helpers ───────────────────────────────────────────────────────────

export function statusToString(
  s: OnChainBountyStatus
): 'open' | 'in-review' | 'verdict-submitted' | 'resolved' {
  if ('open'             in s) return 'open';
  if ('claimed'          in s) return 'in-review';
  if ('verdictSubmitted' in s) return 'verdict-submitted';
  return 'resolved';
}

export function resolutionToString(
  r: OnChainResolution | null
): 'accepted' | 'rejected' | null {
  if (!r) return null;
  if ('accepted' in r) return 'accepted';
  return 'rejected';
}

// ─── Read operations ──────────────────────────────────────────────────────────

/**
 * Fetch all Bounty accounts from the program.
 * Uses a filter on the discriminator only (no extra filters).
 */
export async function fetchAllBounties(): Promise<OnChainBounty[]> {
  const provider = getReadonlyProvider();
  const program  = getProgram(provider);

  // @ts-ignore — account namespace typed at runtime
  const accounts = await program.account.bounty.all();
  return accounts as OnChainBounty[];
}

/**
 * Fetch a single Bounty account by its PDA public key.
 */
export async function fetchBountyByPda(
  pda: PublicKey
): Promise<OnChainBounty | null> {
  const provider = getReadonlyProvider();
  const program  = getProgram(provider);

  try {
    // @ts-ignore
    const account = await program.account.bounty.fetch(pda);
    return { publicKey: pda, account } as OnChainBounty;
  } catch {
    return null;
  }
}

const accounts = () => getProgram(getReadonlyProvider()).account as Record<string, any>;

export async function fetchAllRounds(): Promise<OnChainRound[]> {
  return (await accounts().round.all()).map((r: { account: OnChainRound }) => r.account);
}

export async function fetchRound(bounty: PublicKey): Promise<OnChainRound | null> {
  return accounts().round.fetchNullable(roundPda(bounty));
}

/** Unsettled votes (settling closes them), for one bounty or by one validator. */
export async function fetchVotes(by: { bounty: PublicKey } | { wallet: PublicKey }): Promise<OnChainVote[]> {
  const memcmp = 'bounty' in by
    ? { offset: 8, bytes: by.bounty.toBase58() }
    : { offset: 8 + 32, bytes: by.wallet.toBase58() };
  return (await accounts().vote.all([{ memcmp }])).map((v: { account: OnChainVote }) => v.account);
}

export async function fetchValidator(wallet: PublicKey): Promise<OnChainValidator | null> {
  return accounts().validator.fetchNullable(validatorPda(wallet));
}

/**
 * Fetch the reputation score for a wallet (0 if no account yet).
 */
// Anchor 0.30 omits `UserReputation` from the generated IDL (no instruction takes
// it as a typed account), so decode it by hand instead of via program.account.
// Layout: 8-byte discriminator | wallet: Pubkey (32) | score: u64 LE | bump: u8
const USER_REPUTATION_DISCRIMINATOR = Buffer.from([86, 95, 94, 218, 215, 219, 207, 37]); // sha256("account:UserReputation")[..8]

export async function fetchReputation(wallet: PublicKey): Promise<number> {
  const conn = new Connection(DEVNET_ENDPOINT, 'confirmed');
  const [repPda] = deriveReputationPda(wallet);

  try {
    const info = await conn.getAccountInfo(repPda);
    if (
      !info ||
      !info.owner.equals(PROGRAM_ID) ||
      info.data.length < 48 ||
      !Buffer.from(info.data.subarray(0, 8)).equals(USER_REPUTATION_DISCRIMINATOR)
    ) {
      return 0;
    }
    return Number(Buffer.from(info.data).readBigUInt64LE(40));
  } catch {
    return 0;
  }
}

/**
 * Get SOL balance of a wallet in SOL (float).
 */
export async function fetchSolBalance(wallet: PublicKey): Promise<number> {
  const conn = new Connection(DEVNET_ENDPOINT, 'confirmed');
  const lamports = await conn.getBalance(wallet);
  return lamports / LAMPORTS_PER_SOL;
}

// ─── Write operations ─────────────────────────────────────────────────────────

/** Create a new bounty and lock SOL in escrow. `bountyId` comes from `claimBountyId`. */
export async function createBounty(params: {
  wallet: AnchorWallet;
  bountyId: BN;
  stakeSOL: number;
}): Promise<string> {
  const { wallet, bountyId, stakeSOL } = params;

  const provider = getSigningProvider(wallet);
  const program  = getProgram(provider);

  const stakeLamports = new BN(Math.round(stakeSOL * LAMPORTS_PER_SOL));

  const [bountyPda] = await deriveBountyPda(wallet.publicKey, bountyId);
  const [escrowPda] = await deriveEscrowPda(bountyPda);

  // @ts-ignore
  const txSignature = await program.methods
    .createBounty(bountyId, stakeLamports)
    .accounts({
      submitter:    wallet.publicKey,
      bounty:       bountyPda,
      escrowVault:  escrowPda,
      systemProgram: web3.SystemProgram.programId,
    })
    .rpc();

  return txSignature;
}

/**
 * Claim an open bounty as a fact-checker.
 * Returns the transaction signature.
 */
export async function claimBounty(params: {
  wallet: AnchorWallet;
  bountyPda: PublicKey;
}): Promise<string> {
  const { wallet, bountyPda } = params;
  const provider = getSigningProvider(wallet);
  const program  = getProgram(provider);

  // @ts-ignore
  const txSignature = await program.methods
    .claimBounty()
    .accounts({
      factChecker: wallet.publicKey,
      bounty:      bountyPda,
    })
    .rpc();

  return txSignature;
}

/**
 * Submit a verdict for a claimed bounty and open its review, in one transaction.
 * `verdict` = true means "claim is TRUE/Accepted", false means "FALSE/Rejected"
 * `evidenceIpfsHash` can be an IPFS CID or any ≤128-char string.
 */
export async function submitVerdict(params: {
  wallet: AnchorWallet;
  bountyPda: PublicKey;
  verdict: boolean;
  evidenceIpfsHash: string;
}): Promise<string> {
  const { wallet, bountyPda, verdict, evidenceIpfsHash } = params;
  const provider = getSigningProvider(wallet);
  const program  = getProgram(provider);

  const openRound = await program.methods
    .openRound()
    .accountsPartial({ payer: wallet.publicKey, bounty: bountyPda, round: roundPda(bountyPda) })
    .instruction();

  // @ts-ignore
  const txSignature = await program.methods
    .submitVerdict(verdict, evidenceIpfsHash)
    .accounts({
      factChecker: wallet.publicKey,
      bounty:      bountyPda,
    })
    .postInstructions([openRound])
    .rpc();

  return txSignature;
}

/** Open the review of a verdict that was submitted without one. Anyone may do this. */
export async function openRound(params: { wallet: AnchorWallet; bountyPda: PublicKey }): Promise<string> {
  const { wallet, bountyPda } = params;
  return getProgram(getSigningProvider(wallet)).methods
    .openRound()
    .accountsPartial({ payer: wallet.publicKey, bounty: bountyPda, round: roundPda(bountyPda) })
    .rpc();
}

/** Vote on whether a verdict should be accepted. Locks part of the validator's stake. */
export async function castVote(params: { wallet: AnchorWallet; bountyPda: PublicKey; approve: boolean }): Promise<string> {
  const { wallet, bountyPda, approve } = params;
  return getProgram(getSigningProvider(wallet)).methods
    .castVote(approve)
    .accountsPartial({
      wallet:    wallet.publicKey,
      bounty:    bountyPda,
      round:     roundPda(bountyPda),
      validator: validatorPda(wallet.publicKey),
      vote:      votePda(bountyPda, wallet.publicKey),
    })
    .rpc();
}

/** Settle one's own vote, if the backend hasn't already done it. */
export async function settleVote(params: { wallet: AnchorWallet; bountyPda: PublicKey }): Promise<string> {
  const { wallet, bountyPda } = params;
  return getProgram(getSigningProvider(wallet)).methods
    .settleVote()
    .accountsPartial({
      round:     roundPda(bountyPda),
      vote:      votePda(bountyPda, wallet.publicKey),
      validator: validatorPda(wallet.publicKey),
      wallet:    wallet.publicKey,
    })
    .rpc();
}

/** Add to (positive) or withdraw from (negative) the wallet's validator stake. */
export async function changeValidatorStake(params: { wallet: AnchorWallet; lamports: BN }): Promise<string> {
  const { wallet, lamports } = params;
  const { methods } = getProgram(getSigningProvider(wallet));
  const call = lamports.isNeg() ? methods.withdrawValidator(lamports.neg()) : methods.depositValidator(lamports);
  return call
    .accountsPartial({ wallet: wallet.publicKey, validator: validatorPda(wallet.publicKey), pool: poolPda() })
    .rpc();
}

/** Decide an escalated or expired review (resolver wallet only). */
export async function resolveEscalated(params: {
  wallet: AnchorWallet;
  bountyPda: PublicKey;
  resolution: 'accepted' | 'rejected';
}): Promise<string> {
  const { wallet, bountyPda, resolution } = params;
  const onChain = await fetchBountyByPda(bountyPda);
  if (!onChain) throw new Error('Bounty not found on-chain');
  const [escrowPda]     = await deriveEscrowPda(bountyPda);
  const [reputationPda] = deriveReputationPda(onChain.account.factChecker);

  return getProgram(getSigningProvider(wallet)).methods
    .resolveEscalated(resolution === 'accepted' ? { accepted: {} } : { rejected: {} })
    .accountsStrict({
      resolver: wallet.publicKey,
      settlement: {
        bounty:        bountyPda,
        round:         roundPda(bountyPda),
        escrowVault:   escrowPda,
        pool:          poolPda(),
        submitter:     onChain.account.submitter,
        factChecker:   onChain.account.factChecker,
        reputation:    reputationPda,
        systemProgram: web3.SystemProgram.programId,
      },
    } as any)
    .rpc();
}

/** Refund a claimed bounty whose fact-checker never gave a verdict (resolver wallet only). */
export async function refundAbandoned(params: { wallet: AnchorWallet; bountyPda: PublicKey }): Promise<string> {
  const { wallet, bountyPda } = params;
  const onChain = await fetchBountyByPda(bountyPda);
  if (!onChain) throw new Error('Bounty not found on-chain');
  const [escrowPda] = await deriveEscrowPda(bountyPda);
  return getProgram(getSigningProvider(wallet)).methods
    .refundAbandoned()
    .accountsPartial({
      resolver:    wallet.publicKey,
      bounty:      bountyPda,
      escrowVault: escrowPda,
      submitter:   onChain.account.submitter,
    })
    .rpc();
}

/**
 * Cancel an open (unclaimed) bounty as its submitter: refunds the full escrow
 * and closes the bounty account.
 */
export async function cancelBounty(params: {
  wallet: AnchorWallet;
  bountyPda: PublicKey;
}): Promise<string> {
  const { wallet, bountyPda } = params;
  const provider = getSigningProvider(wallet);
  const program  = getProgram(provider);
  const [escrowPda] = await deriveEscrowPda(bountyPda);

  // @ts-ignore
  const txSignature = await program.methods
    .cancelBounty()
    .accountsPartial({
      submitter:     wallet.publicKey,
      bounty:        bountyPda,
      escrowVault:   escrowPda,
      systemProgram: web3.SystemProgram.programId,
    })
    .rpc();

  return txSignature;
}
