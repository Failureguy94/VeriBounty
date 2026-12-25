/**
 * blockchain.ts
 * ─────────────
 * Combines on-chain state with the text the backend stores (claim, description,
 * category, tags). The chain is the source of truth for everything else.
 */

import { BN } from '@coral-xyz/anchor';
import { PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import type { AnchorWallet } from '@solana/wallet-adapter-react';

import * as chain from './anchorClient';
import type { OnChainBounty, OnChainRound } from './anchorClient';
import type { Audit, Bounty, Evidence, PreScreen, Resolution, Review, UserProfile, ValidatorAccount } from '../types';

// ─── Backend ──────────────────────────────────────────────────────────────────

const BACKEND_URL: string = import.meta.env.VITE_BACKEND_URL ?? 'http://localhost:4000';
const DEFAULT_PUBKEY = '11111111111111111111111111111111';
/** The free-tier backend sleeps when idle and can take most of a minute to wake. */
const BACKEND_TIMEOUT_MS = 60_000;

interface BountyMeta extends chain.ClaimIdentity {
  bountyPDA: string;
  solAmount: number;
  preScreen?: PreScreen;
}

interface BackendEvidence {
  _id: string;
  bountyPDA: string;
  factCheckerWallet: string;
  evidenceText: string;
  createdAt: string;
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(BACKEND_URL + path, {
    signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS),
    ...(body !== undefined && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if (!res.ok) throw new Error(`Server responded ${res.status}`);
  return res.json();
}

/** Same, but retries: saving is safe to repeat, and losing claim text is not. */
async function requestWithRetry<T>(path: string, body?: unknown, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request<T>(path, body);
    } catch (err) {
      if (attempt >= attempts) throw err;
      await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
    }
  }
}

/** Start waking the backend early, so it is ready by the time it is needed. */
export function wakeBackend(): void {
  request('/health').catch(() => undefined);
}

// ─── Adapters ─────────────────────────────────────────────────────────────────

const toSol = (lamports: BN) => lamports.toNumber() / LAMPORTS_PER_SOL;

const adaptEvidence = (e: BackendEvidence): Evidence => ({
  id: e._id,
  submitter: e.factCheckerWallet,
  content: e.evidenceText,
  timestamp: new Date(e.createdAt).getTime(),
});

const adaptReview = (round: OnChainRound): Review => ({
  status:
    'voting' in round.status ? 'voting'
    : 'awaitingAudit' in round.status ? 'awaiting-audit'
    : 'escalated' in round.status ? 'escalated'
    : 'settled',
  approvals: round.approvals,
  rejections: round.rejections,
  deadline: round.deadline.toNumber() * 1000,
  fee: toSol(round.feeLamports),
  rewardPerWinner: toSol(round.rewardPerWinner),
});

function adaptBounty(
  { publicKey, account }: OnChainBounty,
  round: OnChainRound | null | undefined,
  meta: BountyMeta | null | undefined,
  evidence: BackendEvidence[],
  textLoading: boolean,
): Bounty {
  const id = publicKey.toBase58();
  const factChecker = account.factChecker.toBase58();
  return {
    id,
    claim: meta?.claimText ?? `Bounty ${id.slice(0, 8)}`,
    description: meta?.description ?? '',
    textLoading,
    stakeAmount: toSol(account.stakeLamports),
    chainStatus: chain.statusToString(account.status),
    submitter: account.submitter.toBase58(),
    factChecker: factChecker === DEFAULT_PUBKEY ? '' : factChecker,
    submittedVerdict: account.submittedVerdict,
    evidenceIpfsHash: account.evidenceIpfsHash,
    resolution: chain.resolutionToString(account.resolution),
    createdAt: meta ? new Date(meta.createdAt).getTime() : null,
    category: meta?.category ?? 'Other',
    tags: meta?.tags ?? [],
    evidence: evidence.map(adaptEvidence),
    review: round ? adaptReview(round) : null,
    preScreen: meta?.preScreen ?? null,
  };
}

/** What a settled bounty actually paid out, after the review fee. */
export const payoutOf = (b: Bounty) => b.stakeAmount - (b.review?.fee ?? 0);

// ─── Reads ────────────────────────────────────────────────────────────────────

/**
 * Load all bounties. `onData` runs as soon as the chain answers, and again once
 * the backend has supplied the text. Rejects only if the chain can't be read.
 */
export async function loadBounties(onData: (bounties: Bounty[]) => void): Promise<void> {
  const text = Promise.all([
    requestWithRetry<BountyMeta[]>('/claims', undefined, 2).catch(() => []),
    request<BackendEvidence[]>('/evidence').catch(() => []),
  ]);
  const [bounties, rounds] = await Promise.all([chain.fetchAllBounties(), chain.fetchAllRounds()]);
  const roundOf = new Map(rounds.map(r => [r.bounty.toBase58(), r]));

  onData(bounties.map(b => adaptBounty(b, roundOf.get(b.publicKey.toBase58()), null, [], true)));

  const [metas, evidence] = await text;
  const metaOf = new Map(metas.map(m => [m.bountyPDA, m]));
  onData(
    bounties.map(b => {
      const id = b.publicKey.toBase58();
      return adaptBounty(b, roundOf.get(id), metaOf.get(id), evidence.filter(e => e.bountyPDA === id), false);
    }),
  );
}

/** Load one bounty, in the same two steps. `onData(null)` means it doesn't exist. */
export async function loadBounty(id: string, onData: (bounty: Bounty | null) => void): Promise<void> {
  let pda: PublicKey;
  try {
    pda = new PublicKey(id);
  } catch {
    onData(null);
    return;
  }

  const text = Promise.all([
    request<BountyMeta>(`/claims/${id}`).catch(() => null),
    request<BackendEvidence[]>(`/evidence/${id}`).catch(() => []),
  ]);
  const [bounty, round] = await Promise.all([chain.fetchBountyByPda(pda), chain.fetchRound(pda)]);
  if (!bounty) {
    onData(null);
    return;
  }
  onData(adaptBounty(bounty, round, null, [], true));
  const [meta, evidence] = await text;
  onData(adaptBounty(bounty, round, meta, evidence, false));
}

export const fetchAudit = (id: string): Promise<Audit | null> => request<Audit | null>(`/audit/${id}`).catch(() => null);

/** Ask the backend to audit a finished vote, or to settle votes. Harmless to repeat. */
export function requestAudit(id: string): void {
  request(`/audit/${id}`, {}).catch(() => undefined);
}

export async function fetchReviewStatus(id: string): Promise<Review | null> {
  const round = await chain.fetchRound(new PublicKey(id));
  return round && adaptReview(round);
}

/** Bounty id → vote, for this wallet's votes that haven't been settled yet. */
export async function fetchMyVotes(wallet: PublicKey): Promise<Map<string, boolean>> {
  return new Map((await chain.fetchVotes({ wallet })).map(v => [v.bounty.toBase58(), v.approve]));
}

export async function fetchValidatorAccount(wallet: PublicKey): Promise<ValidatorAccount | null> {
  const v = await chain.fetchValidator(wallet);
  if (!v) return null;
  return {
    stake: toSol(v.stake),
    locked: toSol(v.locked),
    available: toSol(v.stake.sub(v.locked)),
    earned: toSol(v.earned),
    slashed: toSol(v.slashed),
    correct: v.correct.toNumber(),
    wrong: v.wrong.toNumber(),
  };
}

/** Load a wallet's profile. Like `loadBounties`, `onData` runs twice. */
export async function loadUserProfile(walletAddress: string, onData: (profile: UserProfile) => void): Promise<void> {
  const wallet = new PublicKey(walletAddress);
  const [reputationScore, solBalance] = await Promise.all([chain.fetchReputation(wallet), chain.fetchSolBalance(wallet)]);

  await loadBounties(all => {
    const newestFirst = (a: Bounty, b: Bounty) => (b.createdAt ?? 0) - (a.createdAt ?? 0);
    const submitted = all.filter(b => b.submitter === walletAddress).sort(newestFirst);
    const claimed = all.filter(b => b.factChecker === walletAddress).sort(newestFirst);
    const resolved = claimed.filter(b => b.chainStatus === 'resolved');
    const accepted = resolved.filter(b => b.resolution === 'accepted');
    const totalStaked = submitted.reduce((sum, b) => sum + b.stakeAmount, 0);

    onData({
      reputationScore,
      solBalance,
      submitted,
      claimed,
      verdictsResolved: resolved.length,
      verdictsAccepted: accepted.length,
      totalStaked,
      totalEarned: accepted.reduce((sum, b) => sum + payoutOf(b), 0),
      successRate: resolved.length > 0 ? Math.round((accepted.length / resolved.length) * 100) : 0,
      badges: [
        { id: 'first-submit', name: 'First bounty', description: 'Created a bounty on-chain', earned: submitted.length >= 1 },
        { id: 'first-claim', name: 'First claim', description: 'Claimed a bounty as a fact-checker', earned: claimed.length >= 1 },
        { id: 'staker', name: '1 SOL staked', description: 'Staked at least 1 SOL across bounties', earned: totalStaked >= 1 },
        { id: 'rep5', name: 'Trusted fact-checker', description: 'Reached a reputation score of 5', earned: reputationScore >= 5 },
      ],
    });
  });
}

// ─── Writes ───────────────────────────────────────────────────────────────────

/**
 * Submit a new claim bounty. The text is saved first: if that fails nothing has
 * been signed or staked, and the text can never be lost after the fact.
 */
export async function submitClaim(params: {
  wallet: AnchorWallet;
  claim: string;
  description: string;
  stakeAmount: number; // SOL
  category: string;
  tags: string[];
  onSaved: () => void;
}): Promise<{ txSignature: string; bountyPda: string }> {
  const { wallet, claim, description, stakeAmount, category, tags, onSaved } = params;

  const identity: chain.ClaimIdentity = {
    submitterWallet: wallet.publicKey.toBase58(),
    claimText: claim,
    description,
    category,
    tags,
    createdAt: Date.now(),
  };
  const bountyId = await chain.claimBountyId(identity);
  const [pda] = await chain.deriveBountyPda(wallet.publicKey, bountyId);
  const meta: BountyMeta = { ...identity, bountyPDA: pda.toBase58(), solAmount: stakeAmount };

  try {
    await requestWithRetry('/claims', meta);
  } catch {
    throw new Error("Couldn't save your claim to the server, so nothing was staked. Please try again.");
  }
  onSaved();

  const txSignature = await chain.createBounty({ wallet, bountyId, stakeSOL: stakeAmount });
  // Now that the bounty exists, this starts the AI pre-screen.
  request('/claims', meta).catch(() => undefined);

  return { txSignature, bountyPda: meta.bountyPDA };
}

interface Action {
  wallet: AnchorWallet;
  bountyPda: string;
}

const onChain = ({ wallet, bountyPda }: Action) => ({ wallet, bountyPda: new PublicKey(bountyPda) });

export const claimBounty = (a: Action) => chain.claimBounty(onChain(a));
export const cancelBounty = (a: Action) => chain.cancelBounty(onChain(a));
export const openReview = (a: Action) => chain.openRound(onChain(a));
export const refundAbandoned = (a: Action) => chain.refundAbandoned(onChain(a));
export const settleVote = (a: Action) => chain.settleVote(onChain(a));

/** Submit a verdict and open its review. Evidence is any text up to 128 bytes. */
export async function submitVerdict(a: Action & { verdict: boolean; evidence: string }): Promise<string> {
  const tx = await chain.submitVerdict({ ...onChain(a), verdict: a.verdict, evidenceIpfsHash: a.evidence });
  // The backend copies the evidence from the chain; it is only a convenience log.
  requestWithRetry('/evidence', { bountyPDA: a.bountyPda }).catch(() => undefined);
  return tx;
}

export async function castVote(a: Action & { approve: boolean }): Promise<string> {
  const tx = await chain.castVote({ ...onChain(a), approve: a.approve });
  requestAudit(a.bountyPda); // does nothing unless this was the last vote
  return tx;
}

export async function resolveEscalated(a: Action & { resolution: Resolution }): Promise<string> {
  const tx = await chain.resolveEscalated({ ...onChain(a), resolution: a.resolution });
  requestAudit(a.bountyPda); // settles the validators' votes
  return tx;
}

/** Positive amounts deposit, negative amounts withdraw. */
export const changeValidatorStake = (wallet: AnchorWallet, sol: number) =>
  chain.changeValidatorStake({ wallet, lamports: new BN(Math.round(sol * LAMPORTS_PER_SOL)) });
