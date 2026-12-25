import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { VeriBounty } from "../target/types/veri_bounty";
import { PublicKey, Keypair, LAMPORTS_PER_SOL, SystemProgram } from "@solana/web3.js";
import { expect } from "chai";
import { expectError, setup } from "./helpers";

describe("veri_bounty", () => {
  // Configure the client to use the local cluster.
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.VeriBounty as Program<VeriBounty>;

  const t = setup();

  // Keypairs for testing
  const submitter = Keypair.generate();
  const factChecker = Keypair.generate();
  const unauthorizedUser = Keypair.generate();

  // PDA seeds constant
  const SEED_BOUNTY = Buffer.from("bounty");
  const SEED_ESCROW_VAULT = Buffer.from("escrow_vault");

  before(async () => {
    // Airdrop SOL to test accounts
    const signature1 = await provider.connection.requestAirdrop(submitter.publicKey, 50 * LAMPORTS_PER_SOL);
    await provider.connection.confirmTransaction(signature1, "confirmed");

    const signature2 = await provider.connection.requestAirdrop(factChecker.publicKey, 5 * LAMPORTS_PER_SOL);
    await provider.connection.confirmTransaction(signature2, "confirmed");

    const signature4 = await provider.connection.requestAirdrop(unauthorizedUser.publicKey, 5 * LAMPORTS_PER_SOL);
    await provider.connection.confirmTransaction(signature4, "confirmed");
  });

  // Helper to derive PDA keys
  const getBountyPda = (submitterPubkey: PublicKey, bountyId: anchor.BN) => {
    return PublicKey.findProgramAddressSync(
      [SEED_BOUNTY, submitterPubkey.toBuffer(), bountyId.toArrayLike(Buffer, "le", 8)],
      program.programId
    );
  };

  const getEscrowVaultPda = (bountyPda: PublicKey) => {
    return PublicKey.findProgramAddressSync(
      [SEED_ESCROW_VAULT, bountyPda.toBuffer()],
      program.programId
    );
  };

  it("Should create a bounty successfully", async () => {
    const bountyId = new anchor.BN(Date.now());
    const stakeAmount = new anchor.BN(1 * LAMPORTS_PER_SOL); // 1 SOL

    const [bountyPda] = getBountyPda(submitter.publicKey, bountyId);
    const [escrowVaultPda] = getEscrowVaultPda(bountyPda);

    await program.methods
      .createBounty(bountyId, stakeAmount)
      .accountsPartial({
        submitter: submitter.publicKey,
        bounty: bountyPda,
        escrowVault: escrowVaultPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([submitter])
      .rpc();

    // Verify bounty account state
    const bountyAccount = await program.account.bounty.fetch(bountyPda);
    expect(bountyAccount.submitter.toBase58()).to.equal(submitter.publicKey.toBase58());
    expect(bountyAccount.bountyId.toString()).to.equal(bountyId.toString());
    expect(bountyAccount.stakeLamports.toString()).to.equal(stakeAmount.toString());
    expect(bountyAccount.factChecker.toBase58()).to.equal(PublicKey.default.toBase58());
    expect(bountyAccount.submittedVerdict).to.be.null;
    expect(JSON.stringify(bountyAccount.status)).to.contain("open");
    expect(bountyAccount.resolution).to.be.null;

    // Verify vault balance: the stake plus the vault's own rent-exempt minimum (space = 0)
    const vaultBalance = await provider.connection.getBalance(escrowVaultPda);
    const vaultRent = await provider.connection.getMinimumBalanceForRentExemption(0);
    expect(vaultBalance).to.equal(stakeAmount.toNumber() + vaultRent);
  });

  it("Should not allow a submitter to claim their own bounty", async () => {
    const bountyId = new anchor.BN(Date.now() + 1);
    const stakeAmount = new anchor.BN(1 * LAMPORTS_PER_SOL);

    const [bountyPda] = getBountyPda(submitter.publicKey, bountyId);
    const [escrowVaultPda] = getEscrowVaultPda(bountyPda);

    await program.methods
      .createBounty(bountyId, stakeAmount)
      .accountsPartial({
        submitter: submitter.publicKey,
        bounty: bountyPda,
        escrowVault: escrowVaultPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([submitter])
      .rpc();

    try {
      await program.methods
        .claimBounty()
        .accountsPartial({
          factChecker: submitter.publicKey,
          bounty: bountyPda,
        })
        .signers([submitter])
        .rpc();
      expect.fail("Should have failed with CannotClaimOwnBounty");
    } catch (err: any) {
      expect(err.message).to.contain("CannotClaimOwnBounty");
    }
  });

  it("Should claim a bounty successfully", async () => {
    const bountyId = new anchor.BN(Date.now() + 2);
    const stakeAmount = new anchor.BN(1 * LAMPORTS_PER_SOL);

    const [bountyPda] = getBountyPda(submitter.publicKey, bountyId);
    const [escrowVaultPda] = getEscrowVaultPda(bountyPda);

    await program.methods
      .createBounty(bountyId, stakeAmount)
      .accountsPartial({
        submitter: submitter.publicKey,
        bounty: bountyPda,
        escrowVault: escrowVaultPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([submitter])
      .rpc();

    await program.methods
      .claimBounty()
      .accountsPartial({
        factChecker: factChecker.publicKey,
        bounty: bountyPda,
      })
      .signers([factChecker])
      .rpc();

    const bountyAccount = await program.account.bounty.fetch(bountyPda);
    expect(bountyAccount.factChecker.toBase58()).to.equal(factChecker.publicKey.toBase58());
    expect(JSON.stringify(bountyAccount.status)).to.contain("claimed");
  });

  it("Should not allow unauthorized users to submit verdict", async () => {
    const bountyId = new anchor.BN(Date.now() + 3);
    const stakeAmount = new anchor.BN(1 * LAMPORTS_PER_SOL);

    const [bountyPda] = getBountyPda(submitter.publicKey, bountyId);
    const [escrowVaultPda] = getEscrowVaultPda(bountyPda);

    await program.methods
      .createBounty(bountyId, stakeAmount)
      .accountsPartial({
        submitter: submitter.publicKey,
        bounty: bountyPda,
        escrowVault: escrowVaultPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([submitter])
      .rpc();

    await program.methods
      .claimBounty()
      .accountsPartial({
        factChecker: factChecker.publicKey,
        bounty: bountyPda,
      })
      .signers([factChecker])
      .rpc();

    try {
      await program.methods
        .submitVerdict(true, "ipfs://evidencehash")
        .accountsPartial({
          factChecker: unauthorizedUser.publicKey,
          bounty: bountyPda,
        })
        .signers([unauthorizedUser])
        .rpc();
      expect.fail("Should have failed with UnauthorizedClaimant");
    } catch (err: any) {
      expect(err.message).to.contain("UnauthorizedClaimant");
    }
  });

  it("Should submit a verdict successfully", async () => {
    const bountyId = new anchor.BN(Date.now() + 4);
    const stakeAmount = new anchor.BN(1 * LAMPORTS_PER_SOL);

    const [bountyPda] = getBountyPda(submitter.publicKey, bountyId);
    const [escrowVaultPda] = getEscrowVaultPda(bountyPda);

    await program.methods
      .createBounty(bountyId, stakeAmount)
      .accountsPartial({
        submitter: submitter.publicKey,
        bounty: bountyPda,
        escrowVault: escrowVaultPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([submitter])
      .rpc();

    await program.methods
      .claimBounty()
      .accountsPartial({
        factChecker: factChecker.publicKey,
        bounty: bountyPda,
      })
      .signers([factChecker])
      .rpc();

    const evidenceHash = "ipfs://QmSomeEvidenceHashHashHash1234567890";
    await program.methods
      .submitVerdict(true, evidenceHash)
      .accountsPartial({
        factChecker: factChecker.publicKey,
        bounty: bountyPda,
      })
      .signers([factChecker])
      .rpc();

    const bountyAccount = await program.account.bounty.fetch(bountyPda);
    expect(bountyAccount.submittedVerdict).to.be.true;
    expect(bountyAccount.evidenceIpfsHash).to.equal(evidenceHash);
    expect(JSON.stringify(bountyAccount.status)).to.contain("verdictSubmitted");
  });

  // ─── Cancel / refund paths ──────────────────────────────────────────────────

  let nextId = Date.now() + 100;
  const createOpenBounty = async (lamports = 1 * LAMPORTS_PER_SOL) => {
    const bountyId = new anchor.BN(nextId++);
    const [bountyPda] = getBountyPda(submitter.publicKey, bountyId);
    const [escrowVaultPda] = getEscrowVaultPda(bountyPda);
    await program.methods
      .createBounty(bountyId, new anchor.BN(lamports))
      .accountsPartial({
        submitter: submitter.publicKey,
        bounty: bountyPda,
        escrowVault: escrowVaultPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([submitter])
      .rpc();
    return { bountyPda, escrowVaultPda };
  };

  const claim = (bountyPda: PublicKey) =>
    program.methods
      .claimBounty()
      .accountsPartial({ factChecker: factChecker.publicKey, bounty: bountyPda })
      .signers([factChecker])
      .rpc();

  it("Should let the submitter cancel an open bounty (full refund, account closed)", async () => {
    const { bountyPda, escrowVaultPda } = await createOpenBounty();
    const before = await provider.connection.getBalance(submitter.publicKey);

    await program.methods
      .cancelBounty()
      .accountsPartial({
        submitter: submitter.publicKey,
        bounty: bountyPda,
        escrowVault: escrowVaultPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([submitter])
      .rpc();

    expect(await provider.connection.getBalance(escrowVaultPda)).to.equal(0);
    expect(await provider.connection.getAccountInfo(bountyPda)).to.be.null;
    const after = await provider.connection.getBalance(submitter.publicKey);
    expect(after - before).to.be.greaterThan(1 * LAMPORTS_PER_SOL - 1);
  });

  it("Should not let anyone else cancel a bounty", async () => {
    const { bountyPda, escrowVaultPda } = await createOpenBounty();
    try {
      await program.methods
        .cancelBounty()
        .accountsPartial({
          submitter: unauthorizedUser.publicKey,
          bounty: bountyPda,
          escrowVault: escrowVaultPda,
          systemProgram: SystemProgram.programId,
        })
        .signers([unauthorizedUser])
        .rpc();
      expect.fail("Should have failed with InvalidSubmitterAccount");
    } catch (err: any) {
      expect(err.message).to.contain("InvalidSubmitterAccount");
    }
  });

  it("Should not allow cancelling a bounty that has been claimed", async () => {
    const { bountyPda, escrowVaultPda } = await createOpenBounty();
    await claim(bountyPda);
    try {
      await program.methods
        .cancelBounty()
        .accountsPartial({
          submitter: submitter.publicKey,
          bounty: bountyPda,
          escrowVault: escrowVaultPda,
          systemProgram: SystemProgram.programId,
        })
        .signers([submitter])
        .rpc();
      expect.fail("Should have failed with BountyNotOpen");
    } catch (err: any) {
      expect(err.message).to.contain("BountyNotOpen");
    }
  });

  it("Should let only the resolver refund an abandoned claimed bounty", async () => {
    const { bountyPda, escrowVaultPda } = await createOpenBounty();
    await expectError(t.refundAbandoned(bountyPda), "BountyNotClaimed");
    await claim(bountyPda);
    await expectError(t.refundAbandoned(bountyPda, unauthorizedUser), "UnauthorizedResolver");

    const before = await provider.connection.getBalance(submitter.publicKey);
    await t.refundAbandoned(bountyPda);

    const bountyAccount = await program.account.bounty.fetch(bountyPda);
    expect(JSON.stringify(bountyAccount.status)).to.contain("resolved");
    expect(JSON.stringify(bountyAccount.resolution)).to.contain("rejected");
    expect(await provider.connection.getBalance(escrowVaultPda)).to.equal(0);
    const after = await provider.connection.getBalance(submitter.publicKey);
    expect(after - before).to.be.greaterThan(1 * LAMPORTS_PER_SOL - 1);
  });

  it("Should not let the resolver refund a bounty that already has a verdict", async () => {
    const { bountyPda } = await createOpenBounty();
    await claim(bountyPda);
    await t.submitForReview(bountyPda, factChecker);
    await expectError(t.refundAbandoned(bountyPda), "BountyNotClaimed");
  });
});
