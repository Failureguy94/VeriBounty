import { Keypair, PublicKey } from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";
import { expect } from "chai";
import { SOL, expectError, setup } from "./helpers";

const SLASH = 0.25 * SOL;

describe("validator review", () => {
  const t = setup();
  const submitter = Keypair.generate();
  const factChecker = Keypair.generate();
  const outsider = Keypair.generate();
  const [v1, v2, v3, v4] = Array.from({ length: 4 }, () => Keypair.generate());

  const validator = (k: Keypair) => t.program.account.validator.fetch(t.validatorPda(k.publicKey));
  const round = (b: PublicKey) => t.program.account.round.fetch(t.roundPda(b));
  const score = async () => {
    const info = await t.connection.getAccountInfo(t.reputationPda(factChecker.publicKey));
    return info ? Number(info.data.readBigUInt64LE(40)) : 0;
  };
  const inReview = async (lamports = SOL) => {
    const bounty = await t.createBounty(submitter, lamports);
    await t.claim(bounty, factChecker);
    await t.submitForReview(bounty, factChecker);
    return bounty;
  };

  before(async () => {
    await t.fund([submitter.publicKey, factChecker.publicKey, outsider.publicKey, v1.publicKey, v2.publicKey, v3.publicKey, v4.publicKey], 20);
    await t.fund([t.auditor.publicKey, t.resolver.publicKey], 5);
    await t.fund([t.pool], 0.01); // same seeding as a real deployment
  });

  it("requires a 1 SOL first deposit, then accepts top-ups", async () => {
    await expectError(t.deposit(v1, 0.5 * SOL), "ValidatorStakeTooLow");
    await Promise.all([v1, v2, v3, v4].map((v) => t.deposit(v, SOL)));
    await t.deposit(v1, SOL);
    expect((await validator(v1)).stake.toNumber()).to.equal(2 * SOL);
    expect((await validator(v2)).stake.toNumber()).to.equal(SOL);
  });

  it("does not let anyone withdraw from someone else's stake", async () => {
    await expectError(
      t.program.methods
        .withdrawValidator(new BN(SOL))
        .accountsPartial({ wallet: outsider.publicKey, validator: t.validatorPda(v1.publicKey), pool: t.pool })
        .signers([outsider])
        .rpc(),
      "Constraint",
    );
    await expectError(t.withdraw(v1, 3 * SOL), "ValidatorStakeLocked");
  });

  it("opens a review only after a verdict", async () => {
    const bounty = await t.createBounty(submitter);
    await t.claim(bounty, factChecker);
    await expectError(
      t.program.methods
        .openRound()
        .accountsPartial({ payer: outsider.publicKey, bounty, round: t.roundPda(bounty) })
        .signers([outsider])
        .rpc(),
      "BountyNotReadyForResolution",
    );
  });

  it("blocks conflicted, unstaked and repeat voters, and early settlement", async () => {
    const bounty = await inReview();
    await Promise.all([t.deposit(submitter, SOL), t.deposit(factChecker, SOL)]);
    await expectError(t.vote(bounty, submitter, false), "ValidatorHasConflict");
    await expectError(t.vote(bounty, factChecker, true), "ValidatorHasConflict");
    await expectError(t.vote(bounty, outsider, true), "AccountNotInitialized");
    await t.vote(bounty, v1, true);
    await expectError(t.vote(bounty, v1, true), "already in use");
    await expectError(t.audit(bounty, true), "RoundNotAwaitingAudit");
    await expectError(t.settleVote(bounty, v1.publicKey), "RoundNotSettled");
    await expectError(t.resolve(bounty, true), "RoundStillInReview");
  });

  it("pays the fact-checker and winning validators when the audit confirms", async () => {
    const bounty = await inReview();
    const before = await Promise.all([v2, v3, v4].map(validator));
    await Promise.all([t.vote(bounty, v2, true), t.vote(bounty, v3, true), t.vote(bounty, v4, false)]);
    await expectError(t.vote(bounty, v1, true), "VotingClosed");
    // 1 SOL staked, 0.25 locked: only 0.75 can leave
    await expectError(t.withdraw(v2, 0.8 * SOL), "ValidatorStakeLocked");

    await expectError(t.audit(bounty, true, outsider), "UnauthorizedAuditor");
    await expectError(t.resolve(bounty, false), "RoundStillInReview");

    const [fc, scoreBefore, poolBefore] = await Promise.all([t.balance(factChecker.publicKey), score(), t.balance(t.pool)]);
    await t.audit(bounty, true);

    expect((await t.balance(factChecker.publicKey)) - fc).to.equal(0.95 * SOL);
    expect((await t.balance(t.pool)) - poolBefore).to.equal(0.05 * SOL);
    expect(await t.balance(t.escrowPda(bounty))).to.equal(0);
    expect(await score()).to.equal(scoreBefore + 1);
    await expectError(t.audit(bounty, true), "RoundNotAwaitingAudit");
    await expectError(t.resolve(bounty, false), "RoundStillInReview");

    // Winners can settle before the loser does; (0.05 fee + 0.25 penalty) / 2 each.
    for (const v of [v2, v3, v4]) await t.settleVote(bounty, v.publicKey);
    await expectError(t.settleVote(bounty, v2.publicKey), "AccountNotInitialized");
    const after = await Promise.all([v2, v3, v4].map(validator));
    const change = after.map((a, i) => a.stake.toNumber() - before[i].stake.toNumber());
    expect(change).to.deep.equal([0.15 * SOL, 0.15 * SOL, -SLASH]);
    expect(after.map((a) => a.locked.toNumber())).to.deep.equal([0, 0, 0]);
    expect(after[0].correct.toNumber()).to.equal(before[0].correct.toNumber() + 1);
    expect(after[2].wrong.toNumber()).to.equal(before[2].wrong.toNumber() + 1);
  });

  it("stops a penalised validator voting until they top up", async () => {
    const bounty = await inReview();
    await expectError(t.vote(bounty, v4, true), "ValidatorStakeTooLow");
    await t.deposit(v4, SLASH);
    await t.vote(bounty, v4, true);
  });

  it("refunds the submitter, minus the fee, when validators reject", async () => {
    const bounty = await inReview(2 * SOL);
    await Promise.all([v1, v2, v3].map((v) => t.vote(bounty, v, false)));
    const [sub, scoreBefore, rent] = await Promise.all([
      t.balance(submitter.publicKey), score(), t.connection.getMinimumBalanceForRentExemption(0),
    ]);
    await t.audit(bounty, true);
    expect((await t.balance(submitter.publicKey)) - sub).to.equal(1.9 * SOL + rent);
    expect(await score()).to.equal(scoreBefore);
    await Promise.all([v1, v2, v3].map((v) => t.settleVote(bounty, v.publicKey)));
    expect((await round(bounty)).rewardPerWinner.toNumber()).to.equal(Math.floor((0.1 * SOL) / 3));
  });

  it("lets only the resolver decide an escalated bounty, even against the majority", async () => {
    const bounty = await inReview();
    await Promise.all([v1, v2, v3].map((v) => t.vote(bounty, v, true)));
    await t.audit(bounty, false);
    expect((await round(bounty)).status).to.have.property("escalated");
    await expectError(t.audit(bounty, true), "RoundNotAwaitingAudit");
    await expectError(t.resolve(bounty, false, outsider), "UnauthorizedResolver");

    const before = await Promise.all([v1, v2, v3].map(validator));
    const sub = await t.balance(submitter.publicKey);
    await t.resolve(bounty, false);
    // Nobody voted with the result, so no fee is charged.
    expect((await t.balance(submitter.publicKey)) - sub).to.be.at.least(SOL);
    expect((await round(bounty)).feeLamports.toNumber()).to.equal(0);
    await Promise.all([v1, v2, v3].map((v) => t.settleVote(bounty, v.publicKey)));
    const after = await Promise.all([v1, v2, v3].map(validator));
    after.forEach((a, i) => expect(before[i].stake.toNumber() - a.stake.toNumber()).to.equal(SLASH));
  });

  it("lets the resolver step in once the window ends without enough votes", async () => {
    const bounty = await inReview();
    await expectError(t.resolve(bounty, true), "RoundStillInReview");
    const deadline = (await round(bounty)).deadline.toNumber();
    // Requires a build with the `short-window` feature.
    expect(deadline - Date.now() / 1000).to.be.lessThan(60);
    for (;;) {
      const now = await t.connection.getBlockTime(await t.connection.getSlot("confirmed"));
      if (now && now > deadline + 1) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    await expectError(t.vote(bounty, v1, true), "VotingClosed");
    const fc = await t.balance(factChecker.publicKey);
    await t.resolve(bounty, true);
    expect((await t.balance(factChecker.publicKey)) - fc).to.equal(SOL);
  });

  it("keeps the pool able to cover every validator's stake", async () => {
    // Settle leftovers from earlier tests is not needed: locked stake stays counted.
    const all = await t.program.account.validator.all();
    const owed = all.reduce((sum, v) => sum + v.account.stake.toNumber(), 0);
    expect(await t.balance(t.pool)).to.be.at.least(owed);

    const v = await validator(v2);
    const free = v.stake.toNumber() - v.locked.toNumber();
    const before = await t.balance(v2.publicKey);
    await t.withdraw(v2, free);
    expect((await t.balance(v2.publicKey)) - before).to.equal(free);
  });
});
