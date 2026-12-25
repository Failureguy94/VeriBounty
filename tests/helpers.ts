import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { VeriBounty } from "../target/types/veri_bounty";

export const SOL = LAMPORTS_PER_SOL;

/** Keys that match constants in lib.rs. They live OUTSIDE the repo — never commit them. */
const loadKey = (envVar: string, file: string) =>
  Keypair.fromSecretKey(
    Uint8Array.from(
      JSON.parse(fs.readFileSync(process.env[envVar] ?? path.join(os.homedir(), ".config", "solana", file), "utf-8")),
    ),
  );

export const setup = () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.VeriBounty as Program<VeriBounty>;
  const { connection } = provider;

  const resolver = loadKey("RESOLVER_KEYPAIR", "veribounty-resolver.json");
  const auditor = loadKey("AUDITOR_KEYPAIR_FILE", "veribounty-auditor.json");

  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const pool = pda(Buffer.from("validator_pool"));
  const validatorPda = (wallet: PublicKey) => pda(Buffer.from("validator"), wallet.toBuffer());
  const roundPda = (bounty: PublicKey) => pda(Buffer.from("round"), bounty.toBuffer());
  const votePda = (bounty: PublicKey, wallet: PublicKey) =>
    pda(Buffer.from("vote"), bounty.toBuffer(), wallet.toBuffer());
  const escrowPda = (bounty: PublicKey) => pda(Buffer.from("escrow_vault"), bounty.toBuffer());
  const reputationPda = (wallet: PublicKey) => pda(Buffer.from("reputation"), wallet.toBuffer());

  const fund = (keys: PublicKey[], sol: number) =>
    Promise.all(
      keys.map(async (key) => {
        const signature = await connection.requestAirdrop(key, sol * SOL);
        await connection.confirmTransaction(signature, "confirmed");
      }),
    );

  // Random ids: bounties are created concurrently.
  const newId = () => new anchor.BN(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));

  const createBounty = async (submitter: Keypair, lamports = SOL) => {
    const id = newId();
    const bounty = pda(Buffer.from("bounty"), submitter.publicKey.toBuffer(), id.toArrayLike(Buffer, "le", 8));
    await program.methods
      .createBounty(id, new anchor.BN(lamports))
      .accountsPartial({ submitter: submitter.publicKey, bounty, escrowVault: escrowPda(bounty) })
      .signers([submitter])
      .rpc();
    return bounty;
  };

  const claim = (bounty: PublicKey, factChecker: Keypair) =>
    program.methods
      .claimBounty()
      .accountsPartial({ factChecker: factChecker.publicKey, bounty })
      .signers([factChecker])
      .rpc();

  /** Submit a verdict and open its review in one transaction, as the app does. */
  const submitForReview = async (bounty: PublicKey, factChecker: Keypair, verdict = true) => {
    const openRound = await program.methods
      .openRound()
      .accountsPartial({ payer: factChecker.publicKey, bounty, round: roundPda(bounty) })
      .instruction();
    await program.methods
      .submitVerdict(verdict, "https://example.com/evidence")
      .accountsPartial({ factChecker: factChecker.publicKey, bounty })
      .postInstructions([openRound])
      .signers([factChecker])
      .rpc();
  };

  const deposit = (wallet: Keypair, lamports: number) =>
    program.methods
      .depositValidator(new anchor.BN(lamports))
      .accountsPartial({ wallet: wallet.publicKey, validator: validatorPda(wallet.publicKey), pool })
      .signers([wallet])
      .rpc();

  const withdraw = (wallet: Keypair, lamports: number) =>
    program.methods
      .withdrawValidator(new anchor.BN(lamports))
      .accountsPartial({ wallet: wallet.publicKey, validator: validatorPda(wallet.publicKey), pool })
      .signers([wallet])
      .rpc();

  const vote = (bounty: PublicKey, wallet: Keypair, approve: boolean) =>
    program.methods
      .castVote(approve)
      .accountsPartial({
        wallet: wallet.publicKey,
        bounty,
        round: roundPda(bounty),
        validator: validatorPda(wallet.publicKey),
        vote: votePda(bounty, wallet.publicKey),
      })
      .signers([wallet])
      .rpc();

  const settlement = async (bounty: PublicKey) => {
    const account = await program.account.bounty.fetch(bounty);
    return {
      bounty,
      round: roundPda(bounty),
      escrowVault: escrowPda(bounty),
      pool,
      submitter: account.submitter,
      factChecker: account.factChecker,
      reputation: reputationPda(account.factChecker),
      systemProgram: SystemProgram.programId,
    };
  };

  const audit = async (bounty: PublicKey, confirm: boolean, signer = auditor) =>
    program.methods
      .auditRound(confirm)
      .accountsStrict({ auditor: signer.publicKey, settlement: await settlement(bounty) })
      .signers([signer])
      .rpc();

  const resolve = async (bounty: PublicKey, accept: boolean, signer = resolver) =>
    program.methods
      .resolveEscalated(accept ? { accepted: {} } : { rejected: {} })
      .accountsStrict({ resolver: signer.publicKey, settlement: await settlement(bounty) })
      .signers([signer])
      .rpc();

  /** Deliberately unsigned by the validator: anyone may settle a vote. */
  const settleVote = (bounty: PublicKey, wallet: PublicKey) =>
    program.methods
      .settleVote()
      .accountsPartial({
        round: roundPda(bounty),
        vote: votePda(bounty, wallet),
        validator: validatorPda(wallet),
        wallet,
      })
      .rpc();

  const refundAbandoned = async (bounty: PublicKey, signer = resolver) => {
    const account = await program.account.bounty.fetch(bounty);
    return program.methods
      .refundAbandoned()
      .accountsPartial({
        resolver: signer.publicKey,
        bounty,
        escrowVault: escrowPda(bounty),
        submitter: account.submitter,
      })
      .signers([signer])
      .rpc();
  };

  const balance = (key: PublicKey) => connection.getBalance(key);

  return {
    program, connection, resolver, auditor, pool,
    validatorPda, roundPda, votePda, escrowPda, reputationPda,
    fund, createBounty, claim, submitForReview, deposit, withdraw, vote,
    audit, resolve, settleVote, refundAbandoned, balance,
  };
};

export const expectError = async (promise: Promise<unknown>, text: string) => {
  let message = "";
  try {
    await promise;
  } catch (err: any) {
    message = `${err.message} ${(err.logs ?? []).join(" ")}`;
  }
  expect(message, `expected a failure mentioning "${text}"`).to.contain(text);
};
