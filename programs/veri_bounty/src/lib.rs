use anchor_lang::prelude::*;
use anchor_lang::solana_program::{program::invoke_signed, system_instruction};
use anchor_lang::system_program;

declare_id!("36aWnuK3fcbHBXhuSDZcEwgnZhgcQKdB9Drgkj8twUMW");

const SEED_BOUNTY: &[u8] = b"bounty";
const SEED_ESCROW_VAULT: &[u8] = b"escrow_vault";
const SEED_REPUTATION: &[u8] = b"reputation";
const SEED_VALIDATOR: &[u8] = b"validator";
const SEED_VALIDATOR_POOL: &[u8] = b"validator_pool";
const SEED_ROUND: &[u8] = b"round";
const SEED_VOTE: &[u8] = b"vote";

/// Stake a validator needs to be allowed to vote.
pub const MIN_VALIDATOR_STAKE: u64 = 1_000_000_000;
/// Stake locked by each vote, and lost if the vote disagrees with the final result.
pub const VOTE_SLASH_LAMPORTS: u64 = 250_000_000;
/// Votes needed before the auditor may act. Odd, so there is always a majority.
pub const VOTES_REQUIRED: u8 = 3;
/// Share of the bounty stake paid to the validators who voted with the result.
pub const REVIEW_FEE_BPS: u64 = 500;
/// After this long without a settled round, the resolver may step in.
#[cfg(not(feature = "short-window"))]
pub const REVIEW_WINDOW_SECS: i64 = 24 * 60 * 60;
/// Test builds only. `deploy.sh` never enables this feature.
#[cfg(feature = "short-window")]
pub const REVIEW_WINDOW_SECS: i64 = 12;

pub const MAX_EVIDENCE_IPFS_HASH_LEN: usize = 128;

/// Only this wallet may settle escalated bounties. Its secret key must never be committed;
/// keep it outside the repo (e.g. ~/.config/solana/veribounty-resolver.json).
pub const TRUSTED_RESOLVER: Pubkey = pubkey!("GFEJ3s8AmahS1SPCsrSAetSc2e8VYAGXfVTJcxF45nKE");

/// Key held by the backend's AI auditor. It can only confirm the validators'
/// majority or escalate to the resolver; it can never choose a different outcome.
pub const TRUSTED_AUDITOR: Pubkey = pubkey!("DeK9xfzLNwzbqXDwfC9LP3YmJ1cpqguJ74wjKWciYUAF");

#[program]
pub mod veri_bounty {
    use super::*;

    pub fn create_bounty(ctx: Context<CreateBounty>, bounty_id: u64, stake_lamports: u64) -> Result<()> {
        require_gt!(stake_lamports, 0, ErrorCode::InvalidStakeAmount);

        let submitter_key = ctx.accounts.submitter.key();
        let bounty_key = ctx.accounts.bounty.key();

        let bounty = &mut ctx.accounts.bounty;
        bounty.submitter = submitter_key;
        bounty.bounty_id = bounty_id;
        bounty.stake_lamports = stake_lamports;
        bounty.fact_checker = Pubkey::default();
        bounty.submitted_verdict = None;
        bounty.status = BountyStatus::Open;
        bounty.resolution = None;
        bounty.evidence_ipfs_hash = String::new();
        bounty.bump = ctx.bumps.bounty;
        bounty.vault_bump = ctx.bumps.escrow_vault;

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.submitter.to_account_info(),
                    to: ctx.accounts.escrow_vault.to_account_info(),
                },
            ),
            stake_lamports,
        )?;

        emit!(BountyCreated {
            bounty: bounty_key,
            submitter: submitter_key,
            bounty_id,
            stake_lamports,
        });

        Ok(())
    }

    pub fn claim_bounty(ctx: Context<ClaimBounty>) -> Result<()> {
        let bounty = &mut ctx.accounts.bounty;
        require!(bounty.status == BountyStatus::Open, ErrorCode::BountyNotOpen);
        require_keys_neq!(
            ctx.accounts.fact_checker.key(),
            bounty.submitter,
            ErrorCode::CannotClaimOwnBounty
        );

        bounty.fact_checker = ctx.accounts.fact_checker.key();
        bounty.status = BountyStatus::Claimed;

        emit!(BountyClaimed {
            bounty: bounty.key(),
            fact_checker: bounty.fact_checker,
        });

        Ok(())
    }

    pub fn submit_verdict(
        ctx: Context<SubmitVerdict>,
        verdict: bool,
        evidence_ipfs_hash: String,
    ) -> Result<()> {
        require!(
            evidence_ipfs_hash.len() <= MAX_EVIDENCE_IPFS_HASH_LEN,
            ErrorCode::EvidenceHashTooLong
        );

        let bounty = &mut ctx.accounts.bounty;
        require!(
            bounty.status == BountyStatus::Claimed,
            ErrorCode::BountyNotClaimed
        );
        require_keys_eq!(
            ctx.accounts.fact_checker.key(),
            bounty.fact_checker,
            ErrorCode::UnauthorizedClaimant
        );

        bounty.submitted_verdict = Some(verdict);
        bounty.evidence_ipfs_hash = evidence_ipfs_hash.clone();
        bounty.status = BountyStatus::VerdictSubmitted;

        emit!(VerdictSubmitted {
            bounty: bounty.key(),
            fact_checker: bounty.fact_checker,
            verdict,
            evidence_ipfs_hash,
        });

        Ok(())
    }

    // ─── Validators ─────────────────────────────────────────────────────────

    /// Become a validator, or top up an existing stake.
    pub fn deposit_validator(ctx: Context<DepositValidator>, lamports: u64) -> Result<()> {
        require_gt!(lamports, 0, ErrorCode::InvalidStakeAmount);

        let validator = &mut ctx.accounts.validator;
        validator.wallet = ctx.accounts.wallet.key();
        validator.bump = ctx.bumps.validator;
        validator.stake = checked_add(validator.stake, lamports)?;
        require_gte!(validator.stake, MIN_VALIDATOR_STAKE, ErrorCode::ValidatorStakeTooLow);

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.wallet.to_account_info(),
                    to: ctx.accounts.pool.to_account_info(),
                },
            ),
            lamports,
        )?;

        emit!(ValidatorStakeChanged { wallet: validator.wallet, stake: validator.stake });
        Ok(())
    }

    /// Withdraw stake that is not locked by an unsettled vote.
    pub fn withdraw_validator(ctx: Context<WithdrawValidator>, lamports: u64) -> Result<()> {
        require_gt!(lamports, 0, ErrorCode::InvalidStakeAmount);

        let validator = &mut ctx.accounts.validator;
        let available = checked_sub(validator.stake, validator.locked)?;
        require_gte!(available, lamports, ErrorCode::ValidatorStakeLocked);
        validator.stake = checked_sub(validator.stake, lamports)?;

        let signer_seeds: [&[u8]; 2] = [SEED_VALIDATOR_POOL, &[ctx.bumps.pool]];
        invoke_signed(
            &system_instruction::transfer(ctx.accounts.pool.key, ctx.accounts.wallet.key, lamports),
            &[
                ctx.accounts.pool.to_account_info(),
                ctx.accounts.wallet.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
            &[&signer_seeds],
        )?;

        emit!(ValidatorStakeChanged { wallet: validator.wallet, stake: validator.stake });
        Ok(())
    }

    /// Open the review of a submitted verdict. Anyone may call this; the app sends
    /// it in the same transaction as `submit_verdict`.
    pub fn open_round(ctx: Context<OpenRound>) -> Result<()> {
        require!(
            ctx.accounts.bounty.status == BountyStatus::VerdictSubmitted,
            ErrorCode::BountyNotReadyForResolution
        );

        let round = &mut ctx.accounts.round;
        round.bounty = ctx.accounts.bounty.key();
        round.deadline = Clock::get()?
            .unix_timestamp
            .checked_add(REVIEW_WINDOW_SECS)
            .ok_or(ErrorCode::MathOverflow)?;
        round.status = RoundStatus::Voting;
        round.bump = ctx.bumps.round;

        emit!(RoundOpened { bounty: round.bounty, deadline: round.deadline });
        Ok(())
    }

    /// Vote on whether the fact-checker's verdict should be accepted.
    pub fn cast_vote(ctx: Context<CastVote>, approve: bool) -> Result<()> {
        let wallet = ctx.accounts.wallet.key();
        let bounty = &ctx.accounts.bounty;
        require_keys_neq!(wallet, bounty.submitter, ErrorCode::ValidatorHasConflict);
        require_keys_neq!(wallet, bounty.fact_checker, ErrorCode::ValidatorHasConflict);

        let round = &mut ctx.accounts.round;
        require!(round.status == RoundStatus::Voting, ErrorCode::VotingClosed);
        require!(
            Clock::get()?.unix_timestamp <= round.deadline,
            ErrorCode::VotingClosed
        );

        let validator = &mut ctx.accounts.validator;
        require_gte!(validator.stake, MIN_VALIDATOR_STAKE, ErrorCode::ValidatorStakeTooLow);
        let available = checked_sub(validator.stake, validator.locked)?;
        require_gte!(available, VOTE_SLASH_LAMPORTS, ErrorCode::ValidatorStakeLocked);
        validator.locked = checked_add(validator.locked, VOTE_SLASH_LAMPORTS)?;

        let vote = &mut ctx.accounts.vote;
        vote.bounty = bounty.key();
        vote.wallet = wallet;
        vote.approve = approve;
        vote.bump = ctx.bumps.vote;

        if approve {
            round.approvals += 1;
        } else {
            round.rejections += 1;
        }
        if round.approvals + round.rejections >= VOTES_REQUIRED {
            round.status = RoundStatus::AwaitingAudit;
        }

        emit!(VoteCast { bounty: vote.bounty, wallet, approve });
        Ok(())
    }

    /// The AI auditor confirms the validators' majority, which settles the bounty,
    /// or escalates it to the resolver.
    pub fn audit_round(ctx: Context<AuditRound>, confirm: bool) -> Result<()> {
        require!(
            ctx.accounts.settlement.round.status == RoundStatus::AwaitingAudit,
            ErrorCode::RoundNotAwaitingAudit
        );

        if !confirm {
            ctx.accounts.settlement.round.status = RoundStatus::Escalated;
            emit!(RoundEscalated { bounty: ctx.accounts.settlement.bounty.key() });
            return Ok(());
        }

        let round = &ctx.accounts.settlement.round;
        let resolution = if round.approvals > round.rejections {
            Resolution::Accepted
        } else {
            Resolution::Rejected
        };
        ctx.accounts
            .settlement
            .settle(ctx.program_id, &ctx.accounts.auditor, resolution)
    }

    /// The resolver decides a bounty the auditor escalated, or one whose review
    /// window ran out (too few votes, or no audit).
    pub fn resolve_escalated(ctx: Context<ResolveEscalated>, resolution: Resolution) -> Result<()> {
        let round = &ctx.accounts.settlement.round;
        let expired = Clock::get()?.unix_timestamp > round.deadline;
        require!(
            round.status == RoundStatus::Escalated
                || (expired && round.status != RoundStatus::Settled),
            ErrorCode::RoundStillInReview
        );
        ctx.accounts
            .settlement
            .settle(ctx.program_id, &ctx.accounts.resolver, resolution)
    }

    /// Pay or penalise one vote once its bounty is settled, and close the vote
    /// account. Anyone may call this; the rent goes back to the validator.
    pub fn settle_vote(ctx: Context<SettleVote>) -> Result<()> {
        let round = &ctx.accounts.round;
        require!(round.status == RoundStatus::Settled, ErrorCode::RoundNotSettled);

        let validator = &mut ctx.accounts.validator;
        let won = Some(ctx.accounts.vote.approve) == round.accepted;
        validator.locked = checked_sub(validator.locked, VOTE_SLASH_LAMPORTS)?;
        if won {
            validator.stake = checked_add(validator.stake, round.reward_per_winner)?;
            validator.earned = checked_add(validator.earned, round.reward_per_winner)?;
            validator.correct = checked_add(validator.correct, 1)?;
        } else {
            validator.stake = checked_sub(validator.stake, VOTE_SLASH_LAMPORTS)?;
            validator.slashed = checked_add(validator.slashed, VOTE_SLASH_LAMPORTS)?;
            validator.wrong = checked_add(validator.wrong, 1)?;
        }

        emit!(VoteSettled { bounty: round.bounty, wallet: validator.wallet, won });
        Ok(())
    }

    /// Refund a bounty whose fact-checker claimed it but never gave a verdict.
    pub fn refund_abandoned(ctx: Context<RefundAbandoned>) -> Result<()> {
        let bounty = &mut ctx.accounts.bounty;
        require!(bounty.status == BountyStatus::Claimed, ErrorCode::BountyNotClaimed);

        transfer_from_escrow(
            ctx.accounts.escrow_vault.to_account_info(),
            ctx.accounts.submitter.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
            ctx.accounts.escrow_vault.lamports(),
            &bounty.key(),
            bounty.vault_bump,
        )?;

        bounty.status = BountyStatus::Resolved;
        bounty.resolution = Some(Resolution::Rejected);

        emit!(BountyResolved {
            bounty: bounty.key(),
            resolver: ctx.accounts.resolver.key(),
            resolution: Resolution::Rejected,
            payout_lamports: bounty.stake_lamports,
            fact_checker: bounty.fact_checker,
            submitter: bounty.submitter,
        });
        Ok(())
    }

    /// Submitter withdraws an unclaimed bounty: the full escrow is refunded and
    /// the bounty account is closed (its rent also goes back to the submitter).
    pub fn cancel_bounty(ctx: Context<CancelBounty>) -> Result<()> {
        let bounty = &ctx.accounts.bounty;
        require!(bounty.status == BountyStatus::Open, ErrorCode::BountyNotOpen);

        let bounty_key = bounty.key();
        let refunded_lamports = ctx.accounts.escrow_vault.lamports();

        transfer_from_escrow(
            ctx.accounts.escrow_vault.to_account_info(),
            ctx.accounts.submitter.to_account_info(),
            ctx.accounts.system_program.to_account_info(),
            refunded_lamports,
            &bounty_key,
            bounty.vault_bump,
        )?;

        emit!(BountyCancelled {
            bounty: bounty_key,
            submitter: ctx.accounts.submitter.key(),
            refunded_lamports,
        });

        Ok(())
    }
}

fn checked_add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or_else(|| error!(ErrorCode::MathOverflow))
}

fn checked_sub(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or_else(|| error!(ErrorCode::MathOverflow))
}

impl<'info> Settlement<'info> {
    /// Pay out the escrow and fix what each vote is worth. The fee goes to the
    /// pool, where `settle_vote` later credits it to the validators who won.
    fn settle(&mut self, program_id: &Pubkey, payer: &Signer<'info>, resolution: Resolution) -> Result<()> {
        require!(
            self.bounty.status == BountyStatus::VerdictSubmitted,
            ErrorCode::BountyNotReadyForResolution
        );

        let accepted = resolution == Resolution::Accepted;
        let (winners, losers) = if accepted {
            (self.round.approvals, self.round.rejections)
        } else {
            (self.round.rejections, self.round.approvals)
        };

        let stake = self.bounty.stake_lamports;
        require_gte!(self.escrow_vault.lamports(), stake, ErrorCode::InsufficientEscrowBalance);

        // Nobody to pay means no fee: the full stake goes to the recipient, and any
        // penalties stay in the pool.
        let (fee, reward) = if winners == 0 {
            (0, 0)
        } else {
            let fee = (stake as u128 * REVIEW_FEE_BPS as u128 / 10_000) as u64;
            let penalties = losers as u64 * VOTE_SLASH_LAMPORTS;
            (fee, checked_add(fee, penalties)? / winners as u64)
        };
        let payout = checked_sub(stake, fee)?;

        let bounty_key = self.bounty.key();
        let vault_bump = self.bounty.vault_bump;
        let vault = self.escrow_vault.to_account_info();
        let system = self.system_program.to_account_info();
        let recipient = if accepted {
            self.fact_checker.to_account_info()
        } else {
            self.submitter.to_account_info()
        };

        transfer_from_escrow(vault.clone(), recipient, system.clone(), payout, &bounty_key, vault_bump)?;
        transfer_from_escrow(vault.clone(), self.pool.to_account_info(), system.clone(), fee, &bounty_key, vault_bump)?;
        // The vault's own rent goes back to the submitter.
        let rent = vault.lamports();
        transfer_from_escrow(vault, self.submitter.to_account_info(), system, rent, &bounty_key, vault_bump)?;

        if accepted {
            upsert_reputation(
                program_id,
                payer,
                &self.fact_checker.key(),
                &self.reputation.to_account_info(),
                &self.system_program,
            )?;
        }

        self.round.status = RoundStatus::Settled;
        self.round.accepted = Some(accepted);
        self.round.fee_lamports = fee;
        self.round.reward_per_winner = reward;

        self.bounty.status = BountyStatus::Resolved;
        self.bounty.resolution = Some(resolution);

        emit!(BountyResolved {
            bounty: bounty_key,
            resolver: payer.key(),
            resolution,
            payout_lamports: payout,
            fact_checker: self.bounty.fact_checker,
            submitter: self.bounty.submitter,
        });
        Ok(())
    }
}

fn transfer_from_escrow<'info>(
    escrow_vault: AccountInfo<'info>,
    recipient: AccountInfo<'info>,
    system_program_ai: AccountInfo<'info>,
    lamports: u64,
    bounty_key: &Pubkey,
    vault_bump: u8,
) -> Result<()> {
    if lamports == 0 {
        return Ok(());
    }

    let signer_seeds: [&[u8]; 3] = [SEED_ESCROW_VAULT, bounty_key.as_ref(), &[vault_bump]];
    invoke_signed(
        &system_instruction::transfer(escrow_vault.key, recipient.key, lamports),
        &[escrow_vault, recipient, system_program_ai],
        &[&signer_seeds],
    )?;

    Ok(())
}

fn upsert_reputation<'info>(
    program_id: &Pubkey,
    payer: &Signer<'info>,
    fact_checker: &Pubkey,
    reputation_ai: &AccountInfo<'info>,
    system_program_program: &Program<'info, System>,
) -> Result<()> {
    let (expected_pda, bump) = Pubkey::find_program_address(
        &[SEED_REPUTATION, fact_checker.as_ref()],
        program_id,
    );
    require_keys_eq!(expected_pda, reputation_ai.key(), ErrorCode::InvalidReputationPda);

    let space = 8 + UserReputation::INIT_SPACE;
    let needs_init = reputation_ai.owner == &system_program::ID && reputation_ai.data_len() == 0;

    if needs_init {
        let rent_lamports = Rent::get()?.minimum_balance(space);
        invoke_signed(
            &system_instruction::create_account(
                &payer.key(),
                reputation_ai.key,
                rent_lamports,
                space as u64,
                program_id,
            ),
            &[
                payer.to_account_info(),
                reputation_ai.clone(),
                system_program_program.to_account_info(),
            ],
            &[&[SEED_REPUTATION, fact_checker.as_ref(), &[bump]]],
        )?;

        let reputation = UserReputation {
            wallet: *fact_checker,
            score: 1,
            bump,
        };
        let mut rep_data = reputation_ai.try_borrow_mut_data()?;
        reputation.try_serialize(&mut &mut rep_data[..])?;
        return Ok(());
    }

    require_keys_eq!(
        *reputation_ai.owner,
        *program_id,
        ErrorCode::ReputationAccountInvalid
    );

    let mut rep_data = reputation_ai.try_borrow_mut_data()?;
    let mut rep_slice: &[u8] = &rep_data;
    let mut reputation = UserReputation::try_deserialize(&mut rep_slice)
        .map_err(|_| error!(ErrorCode::ReputationAccountInvalid))?;

    require_keys_eq!(
        reputation.wallet,
        *fact_checker,
        ErrorCode::ReputationAccountInvalid
    );

    reputation.score = reputation
        .score
        .checked_add(1)
        .ok_or(ErrorCode::MathOverflow)?;
    reputation.bump = bump;
    reputation.try_serialize(&mut &mut rep_data[..])?;

    Ok(())
}

#[derive(Accounts)]
#[instruction(bounty_id: u64)]
pub struct CreateBounty<'info> {
    #[account(mut)]
    pub submitter: Signer<'info>,
    #[account(
        init,
        payer = submitter,
        space = 8 + Bounty::INIT_SPACE,
        seeds = [SEED_BOUNTY, submitter.key().as_ref(), bounty_id.to_le_bytes().as_ref()],
        bump
    )]
    pub bounty: Account<'info, Bounty>,
    /// CHECK: System-owned vault PDA; created by Anchor `init` in this context.
    #[account(
        init,
        payer = submitter,
        space = 0,
        owner = system_program::ID,
        seeds = [SEED_ESCROW_VAULT, bounty.key().as_ref()],
        bump
    )]
    pub escrow_vault: AccountInfo<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimBounty<'info> {
    pub fact_checker: Signer<'info>,
    #[account(
        mut,
        seeds = [SEED_BOUNTY, bounty.submitter.as_ref(), bounty.bounty_id.to_le_bytes().as_ref()],
        bump = bounty.bump
    )]
    pub bounty: Account<'info, Bounty>,
}

#[derive(Accounts)]
pub struct SubmitVerdict<'info> {
    pub fact_checker: Signer<'info>,
    #[account(
        mut,
        seeds = [SEED_BOUNTY, bounty.submitter.as_ref(), bounty.bounty_id.to_le_bytes().as_ref()],
        bump = bounty.bump,
        constraint = bounty.fact_checker == fact_checker.key() @ ErrorCode::UnauthorizedClaimant
    )]
    pub bounty: Account<'info, Bounty>,
}

#[derive(Accounts)]
pub struct DepositValidator<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    #[account(
        init_if_needed,
        payer = wallet,
        space = 8 + Validator::INIT_SPACE,
        seeds = [SEED_VALIDATOR, wallet.key().as_ref()],
        bump
    )]
    pub validator: Account<'info, Validator>,
    #[account(mut, seeds = [SEED_VALIDATOR_POOL], bump)]
    pub pool: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct WithdrawValidator<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    #[account(
        mut,
        has_one = wallet,
        seeds = [SEED_VALIDATOR, wallet.key().as_ref()],
        bump = validator.bump
    )]
    pub validator: Account<'info, Validator>,
    #[account(mut, seeds = [SEED_VALIDATOR_POOL], bump)]
    pub pool: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenRound<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        seeds = [SEED_BOUNTY, bounty.submitter.as_ref(), bounty.bounty_id.to_le_bytes().as_ref()],
        bump = bounty.bump
    )]
    pub bounty: Account<'info, Bounty>,
    #[account(
        init,
        payer = payer,
        space = 8 + Round::INIT_SPACE,
        seeds = [SEED_ROUND, bounty.key().as_ref()],
        bump
    )]
    pub round: Account<'info, Round>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CastVote<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    #[account(
        seeds = [SEED_BOUNTY, bounty.submitter.as_ref(), bounty.bounty_id.to_le_bytes().as_ref()],
        bump = bounty.bump
    )]
    pub bounty: Box<Account<'info, Bounty>>,
    #[account(mut, seeds = [SEED_ROUND, bounty.key().as_ref()], bump = round.bump)]
    pub round: Account<'info, Round>,
    #[account(
        mut,
        has_one = wallet,
        seeds = [SEED_VALIDATOR, wallet.key().as_ref()],
        bump = validator.bump
    )]
    pub validator: Account<'info, Validator>,
    #[account(
        init,
        payer = wallet,
        space = 8 + Vote::INIT_SPACE,
        seeds = [SEED_VOTE, bounty.key().as_ref(), wallet.key().as_ref()],
        bump
    )]
    pub vote: Account<'info, Vote>,
    pub system_program: Program<'info, System>,
}

/// Accounts needed to pay out a reviewed bounty, shared by the auditor and resolver.
#[derive(Accounts)]
pub struct Settlement<'info> {
    #[account(
        mut,
        seeds = [SEED_BOUNTY, bounty.submitter.as_ref(), bounty.bounty_id.to_le_bytes().as_ref()],
        bump = bounty.bump
    )]
    pub bounty: Box<Account<'info, Bounty>>,
    #[account(mut, seeds = [SEED_ROUND, bounty.key().as_ref()], bump = round.bump)]
    pub round: Box<Account<'info, Round>>,
    #[account(
        mut,
        seeds = [SEED_ESCROW_VAULT, bounty.key().as_ref()],
        bump = bounty.vault_bump
    )]
    pub escrow_vault: SystemAccount<'info>,
    #[account(mut, seeds = [SEED_VALIDATOR_POOL], bump)]
    pub pool: SystemAccount<'info>,
    #[account(mut, address = bounty.submitter @ ErrorCode::InvalidSubmitterAccount)]
    pub submitter: SystemAccount<'info>,
    #[account(mut, address = bounty.fact_checker @ ErrorCode::InvalidFactCheckerAccount)]
    pub fact_checker: SystemAccount<'info>,
    /// CHECK: PDA at seeds ["reputation", fact_checker], verified and created/updated in-program.
    #[account(mut)]
    pub reputation: AccountInfo<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AuditRound<'info> {
    #[account(mut, address = TRUSTED_AUDITOR @ ErrorCode::UnauthorizedAuditor)]
    pub auditor: Signer<'info>,
    pub settlement: Settlement<'info>,
}

#[derive(Accounts)]
pub struct ResolveEscalated<'info> {
    #[account(mut, address = TRUSTED_RESOLVER @ ErrorCode::UnauthorizedResolver)]
    pub resolver: Signer<'info>,
    pub settlement: Settlement<'info>,
}

#[derive(Accounts)]
pub struct SettleVote<'info> {
    #[account(seeds = [SEED_ROUND, vote.bounty.as_ref()], bump = round.bump)]
    pub round: Account<'info, Round>,
    #[account(
        mut,
        close = wallet,
        has_one = wallet,
        seeds = [SEED_VOTE, vote.bounty.as_ref(), wallet.key().as_ref()],
        bump = vote.bump
    )]
    pub vote: Account<'info, Vote>,
    #[account(
        mut,
        has_one = wallet,
        seeds = [SEED_VALIDATOR, wallet.key().as_ref()],
        bump = validator.bump
    )]
    pub validator: Account<'info, Validator>,
    #[account(mut)]
    pub wallet: SystemAccount<'info>,
}

#[derive(Accounts)]
pub struct RefundAbandoned<'info> {
    #[account(address = TRUSTED_RESOLVER @ ErrorCode::UnauthorizedResolver)]
    pub resolver: Signer<'info>,
    #[account(
        mut,
        seeds = [SEED_BOUNTY, bounty.submitter.as_ref(), bounty.bounty_id.to_le_bytes().as_ref()],
        bump = bounty.bump
    )]
    pub bounty: Account<'info, Bounty>,
    #[account(
        mut,
        seeds = [SEED_ESCROW_VAULT, bounty.key().as_ref()],
        bump = bounty.vault_bump
    )]
    pub escrow_vault: SystemAccount<'info>,
    #[account(mut, address = bounty.submitter @ ErrorCode::InvalidSubmitterAccount)]
    pub submitter: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelBounty<'info> {
    #[account(mut)]
    pub submitter: Signer<'info>,
    #[account(
        mut,
        close = submitter,
        has_one = submitter @ ErrorCode::InvalidSubmitterAccount,
        seeds = [SEED_BOUNTY, bounty.submitter.as_ref(), bounty.bounty_id.to_le_bytes().as_ref()],
        bump = bounty.bump
    )]
    pub bounty: Account<'info, Bounty>,
    #[account(
        mut,
        seeds = [SEED_ESCROW_VAULT, bounty.key().as_ref()],
        bump = bounty.vault_bump
    )]
    pub escrow_vault: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

// NOTE: do not change the layout of `Bounty` without a migration — live devnet
// accounts must keep deserializing.
#[account]
#[derive(InitSpace)]
pub struct Bounty {
    pub submitter: Pubkey,
    pub bounty_id: u64,
    pub stake_lamports: u64,
    pub fact_checker: Pubkey,
    pub submitted_verdict: Option<bool>,
    #[max_len(MAX_EVIDENCE_IPFS_HASH_LEN)]
    pub evidence_ipfs_hash: String,
    pub status: BountyStatus,
    pub resolution: Option<Resolution>,
    pub bump: u8,
    pub vault_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct UserReputation {
    pub wallet: Pubkey,
    pub score: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Validator {
    pub wallet: Pubkey,
    /// Lamports this validator owns in the pool, including `locked`.
    pub stake: u64,
    /// Part of `stake` held against votes that have not been settled yet.
    pub locked: u64,
    pub earned: u64,
    pub slashed: u64,
    pub correct: u64,
    pub wrong: u64,
    pub bump: u8,
}

/// Validators' review of one submitted verdict.
#[account]
#[derive(InitSpace)]
pub struct Round {
    pub bounty: Pubkey,
    pub approvals: u8,
    pub rejections: u8,
    pub deadline: i64,
    pub status: RoundStatus,
    /// Final result, set when the round is settled.
    pub accepted: Option<bool>,
    pub fee_lamports: u64,
    pub reward_per_winner: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Vote {
    pub bounty: Pubkey,
    pub wallet: Pubkey,
    pub approve: bool,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum RoundStatus {
    Voting,
    AwaitingAudit,
    Escalated,
    Settled,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum BountyStatus {
    Open,
    Claimed,
    VerdictSubmitted,
    Resolved,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum Resolution {
    Accepted,
    Rejected,
}

#[event]
pub struct BountyCreated {
    pub bounty: Pubkey,
    pub submitter: Pubkey,
    pub bounty_id: u64,
    pub stake_lamports: u64,
}

#[event]
pub struct BountyClaimed {
    pub bounty: Pubkey,
    pub fact_checker: Pubkey,
}

#[event]
pub struct VerdictSubmitted {
    pub bounty: Pubkey,
    pub fact_checker: Pubkey,
    pub verdict: bool,
    pub evidence_ipfs_hash: String,
}

#[event]
pub struct BountyResolved {
    pub bounty: Pubkey,
    pub resolver: Pubkey,
    pub resolution: Resolution,
    pub payout_lamports: u64,
    pub fact_checker: Pubkey,
    pub submitter: Pubkey,
}

#[event]
pub struct BountyCancelled {
    pub bounty: Pubkey,
    pub submitter: Pubkey,
    pub refunded_lamports: u64,
}

#[event]
pub struct ValidatorStakeChanged {
    pub wallet: Pubkey,
    pub stake: u64,
}

#[event]
pub struct RoundOpened {
    pub bounty: Pubkey,
    pub deadline: i64,
}

#[event]
pub struct VoteCast {
    pub bounty: Pubkey,
    pub wallet: Pubkey,
    pub approve: bool,
}

#[event]
pub struct RoundEscalated {
    pub bounty: Pubkey,
}

#[event]
pub struct VoteSettled {
    pub bounty: Pubkey,
    pub wallet: Pubkey,
    pub won: bool,
}

#[error_code]
pub enum ErrorCode {
    #[msg("Stake amount must be greater than zero")]
    InvalidStakeAmount,
    #[msg("Bounty is not open for claiming")]
    BountyNotOpen,
    #[msg("Submitter cannot claim their own bounty")]
    CannotClaimOwnBounty,
    #[msg("Bounty must be claimed before verdict submission")]
    BountyNotClaimed,
    #[msg("Only the claiming fact-checker can submit the verdict")]
    UnauthorizedClaimant,
    #[msg("Evidence IPFS hash exceeds maximum length")]
    EvidenceHashTooLong,
    #[msg("Bounty is not ready for resolution")]
    BountyNotReadyForResolution,
    #[msg("Only the trusted resolver can resolve bounties")]
    UnauthorizedResolver,
    #[msg("Escrow vault does not hold enough lamports")]
    InsufficientEscrowBalance,
    #[msg("Submitter account does not match bounty submitter")]
    InvalidSubmitterAccount,
    #[msg("Fact-checker account does not match bounty claimant")]
    InvalidFactCheckerAccount,
    #[msg("Invalid reputation PDA for fact-checker")]
    InvalidReputationPda,
    #[msg("Invalid or corrupted reputation account")]
    ReputationAccountInvalid,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Only the trusted auditor can confirm or escalate a review")]
    UnauthorizedAuditor,
    #[msg("Validators need at least 1 SOL staked")]
    ValidatorStakeTooLow,
    #[msg("Not enough unlocked stake: part of it is held against unsettled votes")]
    ValidatorStakeLocked,
    #[msg("You can't review a bounty you submitted or fact-checked")]
    ValidatorHasConflict,
    #[msg("Voting on this verdict has closed")]
    VotingClosed,
    #[msg("This review is not waiting for an audit")]
    RoundNotAwaitingAudit,
    #[msg("This verdict is still being reviewed by validators")]
    RoundStillInReview,
    #[msg("This review has not been settled yet")]
    RoundNotSettled,
}
