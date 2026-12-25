# VeriBounty

Fact-checking bounties on Solana devnet. Live app: https://veribounty-rose.vercel.app

Someone stakes SOL on a claim they want checked. A fact-checker investigates and submits a verdict, staked validators vote on it, and an AI check confirms the vote or passes the case to a person. Payouts happen on-chain.

## How a bounty works

1. **Create.** The submitter locks at least 0.1 SOL in escrow. They can cancel for a full refund until someone claims it.
2. **Claim and verdict.** A fact-checker claims the bounty and submits true or false, with evidence. This opens a 24-hour review.
3. **Vote.** The first 3 validators approve or reject the verdict. The submitter and fact-checker can't vote.
4. **AI check.** The backend looks for sources and reaches its own answer. If it is confident and agrees with the majority, the bounty is settled. Otherwise it is escalated.
5. **Settle.** If accepted, the stake pays the fact-checker and their reputation goes up. If rejected, it returns to the submitter. Either way, 5% goes to the validators who voted with the result.

The resolver, a trusted wallet, decides only escalated bounties and reviews that ran past 24 hours. It can also refund a claimed bounty that never got a verdict.

### Validators

- Staking at least 1 SOL lets you vote. Unlocked stake can be withdrawn at any time.
- Each vote locks 0.25 SOL. Voting against the final result loses it to the validators who voted with the result.

### What to know about trust

- The AI key can only confirm the validators' majority or escalate. It can't pick another outcome.
- The AI can be wrong. It escalates when it is unsure or has no sources.
- A bounty's id is a hash of its claim text, so the text can't be swapped later.
- Votes are public, and one person can run several validators.
- The program has not been audited. Use it on devnet only.

## Layout

| Path | What it is |
|---|---|
| `programs/veri_bounty` | Anchor program: escrow, validator stakes, reviews |
| `backend` | Express and MongoDB: claim text, evidence log, AI checks |
| `app` | React client |
| `tests`, `test.sh` | Contract tests |

## Run it locally

You need Node 24, and for the program: Rust, Solana CLI 4.3+, `cargo install cargo-build-sbf`, and Anchor CLI 0.30.

```bash
cd backend && cp .env.example .env && npm install && npm run dev   # set MONGODB_URI first
cd app && cp .env.example .env && npm install && npm run dev       # set VITE_BACKEND_URL=http://localhost:4000
```

## Keys

These live outside the repo. Never commit them.

| Key | File | Used for |
|---|---|---|
| Resolver | `~/.config/solana/veribounty-resolver.json` | Deciding escalated bounties in the app |
| AI auditor | `~/.config/solana/veribounty-auditor.json` | Backend `AUDITOR_KEYPAIR` (paste the file's contents) |

Their public keys are constants in `programs/veri_bounty/src/lib.rs`. To use your own, change them there, in `app/.env` and in `backend/src/services/solana.ts`, then redeploy.

## Test and deploy

```bash
npm install && bash test.sh   # contract tests on a throwaway local validator
bash deploy.sh                # build and upgrade the devnet program, and copy the IDL
```

Solana accepts only SBPF v3 programs, so older Solana tools can't deploy this. Both scripts use the tools in `$SOLANA_TOOLS` if you keep a newer version next to an old one.

Vercel deploys `app` and Render deploys `backend` (see `render.yaml`) from `main`. Without `AUDITOR_KEYPAIR` and `GEMINI_API_KEY` on Render, reviews wait 24 hours for the resolver.

Google's free tier allows only about 20 searches a day. After that the AI check uses Wikipedia.
