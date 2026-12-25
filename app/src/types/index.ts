// ─── On-chain status (mirrors the Anchor enum) ───────────────────────────────
export type ChainStatus =
  | 'open'
  | 'in-review'
  | 'verdict-submitted'
  | 'resolved';

export type Resolution = 'accepted' | 'rejected';

// ─── Evidence (off-chain copy, stored in backend DB) ──────────────────────────
export interface Evidence {
  id: string;
  submitter: string;
  content: string;
  timestamp: number;
}

// ─── Validators' review of a verdict ─────────────────────────────────────────
export interface Review {
  status: 'voting' | 'awaiting-audit' | 'escalated' | 'settled';
  approvals: number;
  rejections: number;
  /** After this (ms), the resolver may decide without a finished review. */
  deadline: number;
  /** In SOL, taken from the stake when the review was settled. */
  fee: number;
  /** In SOL, for each validator who voted with the result. */
  rewardPerWinner: number;
}

/** The AI auditor's opinion, stored by the backend. */
export interface Audit {
  decision: 'confirm' | 'escalate';
  claimIsTrue: boolean | null;
  reasoning: string;
  sources: { title: string; url: string }[];
}

export interface PreScreen {
  riskScore: number;
  reason: string;
}

// ─── Core Bounty type — the on-chain account plus its off-chain text ─────────
export interface Bounty {
  /** Base58 address of the Bounty PDA */
  id: string;
  claim: string;
  description: string;
  /** The text lives on the backend, which can take a while to wake up. */
  textLoading: boolean;
  /** In SOL (converted from lamports) */
  stakeAmount: number;
  chainStatus: ChainStatus;
  submitter: string;
  /** Empty if unclaimed */
  factChecker: string;
  submittedVerdict: boolean | null;
  /** Evidence reference stored on-chain */
  evidenceIpfsHash: string;
  resolution: Resolution | null;
  /** null until the off-chain text has loaded, or if it was never saved */
  createdAt: number | null;
  category: string;
  tags: string[];
  evidence: Evidence[];
  review: Review | null;
  preScreen: PreScreen | null;
}

// ─── Validator ───────────────────────────────────────────────────────────────
export interface ValidatorAccount {
  /** All in SOL */
  stake: number;
  locked: number;
  available: number;
  earned: number;
  slashed: number;
  correct: number;
  wrong: number;
}

// ─── User Profile ────────────────────────────────────────────────────────────
export interface UserProfile {
  reputationScore: number;
  submitted: Bounty[];
  claimed: Bounty[];
  /** Claimed bounties that have been resolved (accepted or rejected) */
  verdictsResolved: number;
  verdictsAccepted: number;
  totalStaked: number;
  totalEarned: number;
  successRate: number; // percentage
  solBalance: number;
  badges: Badge[];
}

export interface Badge {
  id: string;
  name: string;
  description: string;
  earned: boolean;
}
