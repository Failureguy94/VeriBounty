import { PublicKey } from "@solana/web3.js";
import { AuditModel } from "../models/Audit";
import { ClaimModel } from "../models/Claim";
import { FactCheck, factCheck } from "./factCheck";
import {
  ChainBounty,
  ChainRound,
  auditorReady,
  fetchAllRounds,
  fetchBounty,
  fetchRound,
  fetchVotes,
  sendAudit,
  settleVotes
} from "./solana";

const MIN_CONFIDENCE = 0.75;
const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 60_000;
const SWEEP_EVERY_MS = 10 * 60_000;

export interface Decision extends FactCheck {
  decision: "confirm" | "escalate";
}

/**
 * Confirm only if the AI is confident, has sources, and independently reaches the
 * same result as the validators' majority. Everything else goes to a human.
 */
export const decide = (check: FactCheck, factCheckerVerdict: boolean, majorityApproves: boolean): Decision => {
  const wouldApprove = check.claimIsTrue === factCheckerVerdict;
  const confirm =
    check.claimIsTrue !== null &&
    check.confidence >= MIN_CONFIDENCE &&
    check.sources.length > 0 &&
    wouldApprove === majorityApproves;
  return { ...check, decision: confirm ? "confirm" : "escalate" };
};

const escalation = (reasoning: string): Decision => ({
  decision: "escalate",
  claimIsTrue: null,
  confidence: 0,
  reasoning,
  sources: []
});

const getDecision = async (id: string, bounty: ChainBounty, round: ChainRound, attempt: number): Promise<Decision> => {
  const claim = await ClaimModel.findOne({ bountyPDA: id });
  if (!claim) return escalation("The claim's text was never saved, so it could not be checked automatically.");
  try {
    const check = await factCheck({
      claim: claim.claimText,
      context: claim.description,
      evidence: bounty.evidenceIpfsHash
    });
    return decide(check, bounty.submittedVerdict === true, round.approvals > round.rejections);
  } catch (error) {
    if (attempt < MAX_ATTEMPTS) throw error;
    console.error(`AI check of ${id} failed ${attempt} times, escalating:`, (error as Error).message);
    return escalation("The automatic check was unavailable, so a person will decide.");
  }
};

const logFailure = (error: Error) => console.error("Review failed:", error.message);

const running = new Set<string>();

/**
 * Move a bounty's review as far as it can go: audit it if voting has finished,
 * then settle its votes. Safe to call at any time, by anyone; the on-chain state
 * decides what happens.
 */
export const processRound = async (id: string): Promise<void> => {
  if (!auditorReady || running.has(id)) return;
  running.add(id);
  try {
    const key = new PublicKey(id);
    let round = await fetchRound(key);
    if (!round) return;

    if ("awaitingAudit" in round.status) {
      const saved = await AuditModel.findOne({ bountyPDA: id });
      if (saved?.lastAttemptAt && Date.now() - saved.lastAttemptAt.getTime() < RETRY_AFTER_MS) return;

      const { attempts } = await AuditModel.findOneAndUpdate(
        { bountyPDA: id },
        { $inc: { attempts: 1 }, $set: { lastAttemptAt: new Date() } },
        { upsert: true, new: true }
      );
      const bounty = await fetchBounty(key);
      if (!bounty) return;

      // A saved decision whose transaction failed is sent again, not asked again.
      let decision = saved?.decision;
      if (!decision) {
        const result = await getDecision(id, bounty, round, attempts).catch((error) => {
          setTimeout(() => void processRound(id).catch(logFailure), RETRY_AFTER_MS + 1000).unref();
          throw error;
        });
        await AuditModel.updateOne({ bountyPDA: id }, { $set: result });
        decision = result.decision;
      }
      const txSignature = await sendAudit(key, bounty, decision === "confirm");
      await AuditModel.updateOne({ bountyPDA: id }, { $set: { txSignature } });
      console.log(`Audit of ${id}: ${decision}`);
      round = await fetchRound(key);
    }

    if (round && "settled" in round.status) await settleVotes(key, await fetchVotes(key));
  } finally {
    running.delete(id);
  }
};

/** Pick up reviews nobody asked about, e.g. because the server was asleep. */
const sweep = async (): Promise<void> => {
  const [rounds, votes] = await Promise.all([fetchAllRounds(), fetchVotes()]);
  const unsettled = new Set(votes.map((v) => v.bounty.toBase58()));
  const due = rounds.filter(
    (r) => "awaitingAudit" in r.status || ("settled" in r.status && unsettled.has(r.bounty.toBase58()))
  );
  for (const r of due) {
    await processRound(r.bounty.toBase58()).catch(logFailure);
  }
};

export const startSweeping = (): void => {
  if (!auditorReady) {
    console.warn("⚠️  AUDITOR_KEYPAIR is not set. Reviews will wait for the resolver.");
    return;
  }
  const run = () => sweep().catch((error: Error) => console.error("Sweep failed:", error.message));
  void run();
  setInterval(run, SWEEP_EVERY_MS).unref();
};
