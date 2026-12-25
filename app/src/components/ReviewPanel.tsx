import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAnchorWallet } from '@solana/wallet-adapter-react';
import type { Audit, Bounty, ValidatorAccount } from '../types';
import { castVote, fetchAudit, fetchMyVotes, fetchValidatorAccount, openReview, settleVote } from '../lib/blockchain';
import { MIN_VALIDATOR_STAKE_SOL, REVIEW_FEE, VOTES_REQUIRED, VOTE_PENALTY_SOL } from '../lib/anchorClient';
import { formatDateTime, formatSol } from '../lib/format';
import { runTx } from '../lib/toast';
import { Button, DetailList, Section, buttonClasses } from './ui';

const STATUS_TEXT = {
  voting: 'Validators are voting',
  'awaiting-audit': 'Voting is over. The AI check is running, which usually takes a minute or two.',
  escalated: 'The AI did not confirm the vote, so the resolver will decide.',
  settled: 'Review complete',
} as const;

/** Votes, AI check and voting buttons for a submitted verdict. */
const ReviewPanel = ({ bounty, onChange }: { bounty: Bounty; onChange: () => void }) => {
  const wallet = useAnchorWallet();
  const address = wallet?.publicKey.toBase58();
  const { review } = bounty;

  const [audit, setAudit] = useState<Audit | null>(null);
  const [validator, setValidator] = useState<ValidatorAccount | null>(null);
  const [myVote, setMyVote] = useState<boolean | null>(null);
  const [checkedFor, setCheckedFor] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (review?.status === 'escalated' || review?.status === 'settled') void fetchAudit(bounty.id).then(setAudit);
  }, [bounty.id, review?.status]);

  useEffect(() => {
    if (!wallet) return;
    let current = true;
    Promise.all([fetchValidatorAccount(wallet.publicKey), fetchMyVotes(wallet.publicKey)])
      .then(([account, votes]) => {
        if (!current) return;
        setValidator(account);
        setMyVote(votes.get(bounty.id) ?? null);
        setCheckedFor(wallet.publicKey.toBase58());
      })
      .catch(console.error);
    return () => {
      current = false;
    };
  }, [wallet, bounty]);

  const act = async (name: string, pending: string, success: string, action: () => Promise<unknown>) => {
    setBusy(name);
    if (await runTx(pending, success, action)) onChange();
    setBusy(null);
  };

  if (!review) {
    return (
      <Section title="Validator review">
        <p className="text-sm text-ink-2">The review of this verdict hasn't been opened yet.</p>
        {wallet && (
          <Button
            variant="secondary"
            size="sm"
            className="mt-3"
            loading={busy === 'open'}
            onClick={() => act('open', 'Opening review…', 'Review opened.', () => openReview({ wallet, bountyPda: bounty.id }))}
          >
            Open review
          </Button>
        )}
      </Section>
    );
  }

  const votes = review.approvals + review.rejections;
  const expired = Date.now() > review.deadline;
  const involved = address === bounty.submitter || address === bounty.factChecker;
  const vote = (approve: boolean) =>
    wallet &&
    act(approve ? 'approve' : 'reject', 'Casting vote…', 'Vote cast.', () =>
      castVote({ wallet, bountyPda: bounty.id, approve }),
    );

  let voting = null;
  if (review.status === 'voting' && !expired) {
    if (!wallet) voting = <p className="text-ink-2">Connect a validator wallet to vote.</p>;
    else if (involved) voting = <p className="text-ink-2">You are part of this bounty, so you can't vote on it.</p>;
    else if (checkedFor !== address) voting = <p className="text-ink-3">Checking your validator stake…</p>;
    else if (myVote !== null) {
      voting = <p className="text-ink-2">You voted to {myVote ? 'approve' : 'reject'}. The result comes after {VOTES_REQUIRED} votes.</p>;
    } else if (!validator || validator.stake < MIN_VALIDATOR_STAKE_SOL || validator.available < VOTE_PENALTY_SOL) {
      voting = (
        <>
          <p className="text-ink-2">
            {validator
              ? 'Your unlocked validator stake is too low to vote.'
              : `Only validators can vote. Anyone can become one by staking ${MIN_VALIDATOR_STAKE_SOL} SOL.`}
          </p>
          <Link to="/validators" className={buttonClasses('secondary', 'sm', 'mt-3')}>
            {validator ? 'Add stake' : 'Become a validator'}
          </Link>
        </>
      );
    } else {
      voting = (
        <>
          <p className="text-ink-2">
            Is the fact-checker's verdict, that the claim is <strong>{bounty.submittedVerdict ? 'true' : 'false'}</strong>, correct?
            Voting locks {formatSol(VOTE_PENALTY_SOL)} of your stake. You lose it if the final result goes against your vote.
          </p>
          <div className="mt-3 flex gap-2">
            <Button size="sm" loading={busy === 'approve'} disabled={busy !== null} onClick={() => vote(true)}>
              Approve verdict
            </Button>
            <Button size="sm" variant="danger" loading={busy === 'reject'} disabled={busy !== null} onClick={() => vote(false)}>
              Reject verdict
            </Button>
          </div>
        </>
      );
    }
  }

  return (
    <Section title="Validator review" aside={`${votes} of ${VOTES_REQUIRED} votes`}>
      <p className="font-medium text-ink">
        {expired && review.status !== 'settled' && review.status !== 'escalated'
          ? 'The review window ended, so the resolver can now decide.'
          : STATUS_TEXT[review.status]}
      </p>

      <div className="mt-4 max-w-md">
        <DetailList
          items={[
            { label: 'Approve', value: review.approvals },
            { label: 'Reject', value: review.rejections },
            ...(review.status === 'settled'
              ? [
                  { label: 'Review fee', value: formatSol(review.fee) },
                  { label: 'Paid to each winning validator', value: formatSol(review.rewardPerWinner) },
                ]
              : [
                  { label: 'Review fee', value: `${REVIEW_FEE * 100}% of the stake` },
                  { label: 'Review ends by', value: formatDateTime(review.deadline) },
                ]),
          ]}
        />
      </div>

      {voting && <div className="mt-5 text-sm">{voting}</div>}

      {review.status === 'settled' && checkedFor === address && myVote !== null && wallet && (
        <div className="mt-5 text-sm">
          <p className="text-ink-2">Your vote hasn't been settled yet. This normally happens by itself.</p>
          <Button
            size="sm"
            variant="secondary"
            className="mt-3"
            loading={busy === 'settle'}
            onClick={() => act('settle', 'Settling vote…', 'Vote settled.', () => settleVote({ wallet, bountyPda: bounty.id }))}
          >
            Settle my vote
          </Button>
        </div>
      )}

      {audit && (
        <div className="mt-6 border-l-2 border-rule-strong pl-4 text-sm">
          <p className="font-medium text-ink">
            AI check: {audit.decision === 'confirm' ? 'confirmed the vote' : 'sent to the resolver'}
          </p>
          <p className="mt-1 text-ink-2">{audit.reasoning}</p>
          {audit.sources.length > 0 && (
            <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
              {audit.sources.map(s => (
                <a key={s.url} href={s.url} target="_blank" rel="noopener noreferrer" className="link">
                  {s.title}
                </a>
              ))}
            </p>
          )}
          <p className="mt-2 text-xs text-ink-3">AI can be wrong. It can't choose a result, only confirm the validators or ask a person.</p>
        </div>
      )}
    </Section>
  );
};

export default ReviewPanel;
