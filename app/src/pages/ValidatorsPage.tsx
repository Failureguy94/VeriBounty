import { useCallback, useEffect, useState } from 'react';
import { useAnchorWallet } from '@solana/wallet-adapter-react';
import { WalletMultiButton } from '@solana/wallet-adapter-react-ui';
import type { Bounty, ValidatorAccount } from '../types';
import { changeValidatorStake, fetchMyVotes, fetchValidatorAccount, loadBounties } from '../lib/blockchain';
import { MIN_VALIDATOR_STAKE_SOL, REVIEW_FEE, VOTES_REQUIRED, VOTE_PENALTY_SOL } from '../lib/anchorClient';
import { formatSol } from '../lib/format';
import { runTx } from '../lib/toast';
import BountyRow from '../components/BountyRow';
import DevnetHelp from '../components/DevnetHelp';
import { Button, Container, EmptyState, Field, PageHeader, Panel, Section, Skeleton, StatGrid } from '../components/ui';

const ValidatorsPage = () => {
  const wallet = useAnchorWallet();
  const address = wallet?.publicKey.toBase58();

  const [bounties, setBounties] = useState<Bounty[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [account, setAccount] = useState<ValidatorAccount | null>(null);
  const [votes, setVotes] = useState<Map<string, boolean>>(new Map());
  const [accountLoading, setAccountLoading] = useState(false);
  const [amount, setAmount] = useState('1');
  const [busy, setBusy] = useState<'deposit' | 'withdraw' | null>(null);

  const load = useCallback(() => {
    setFailed(false);
    loadBounties(setBounties).catch(err => {
      console.error(err);
      setFailed(true);
    });
  }, []);
  useEffect(load, [load]);

  const loadAccount = useCallback(async () => {
    if (!wallet) return;
    const [nextAccount, nextVotes] = await Promise.all([fetchValidatorAccount(wallet.publicKey), fetchMyVotes(wallet.publicKey)]);
    setAccount(nextAccount);
    setVotes(nextVotes);
  }, [wallet]);

  useEffect(() => {
    setAccount(null);
    setVotes(new Map());
    setAccountLoading(true);
    loadAccount().catch(console.error).finally(() => setAccountLoading(false));
  }, [loadAccount]);

  const sol = Number(amount);
  const valid = Number.isFinite(sol) && sol > 0;
  const canDeposit = valid && (account?.stake ?? 0) + sol >= MIN_VALIDATOR_STAKE_SOL;
  const canWithdraw = valid && !!account && sol <= account.available;

  const change = async (kind: 'deposit' | 'withdraw') => {
    if (!wallet) return;
    setBusy(kind);
    const done = await runTx(
      'Waiting for wallet approval…',
      kind === 'deposit' ? `${formatSol(sol)} staked.` : `${formatSol(sol)} returned to your wallet.`,
      () => changeValidatorStake(wallet, kind === 'deposit' ? sol : -sol),
    );
    if (done) await loadAccount().catch(console.error);
    setBusy(null);
  };

  const open = (bounties ?? []).filter(b => b.review?.status === 'voting' && Date.now() < b.review.deadline);
  const voted = (bounties ?? []).filter(b => votes.has(b.id));
  const toReview = open.filter(b => !votes.has(b.id) && b.submitter !== address && b.factChecker !== address);

  return (
    <Container className="py-10 sm:py-14">
      <PageHeader
        eyebrow="Validators"
        title="Review verdicts, earn fees"
        description={
          <p>
            Validators decide whether a fact-checker's verdict is right. Stake at least {MIN_VALIDATOR_STAKE_SOL} SOL to take part.
          </p>
        }
      />

      <div className="mt-10 grid gap-10 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-14">
        <div className="min-w-0 space-y-12">
          {account && (
            <StatGrid
              items={[
                { label: 'Staked', value: formatSol(account.stake) },
                { label: 'Locked in votes', value: formatSol(account.locked) },
                { label: 'Earned', value: formatSol(account.earned) },
                { label: 'Right / wrong', value: `${account.correct} / ${account.wrong}` },
              ]}
            />
          )}

          <Section title="Verdicts waiting for votes" aside={bounties && toReview.length}>
            {failed ? (
              <EmptyState title="Couldn't load reviews" action={<Button variant="secondary" onClick={load}>Try again</Button>}>
                The Solana devnet RPC didn't respond. This is usually temporary.
              </EmptyState>
            ) : !bounties ? (
              <Skeleton className="h-24" />
            ) : toReview.length === 0 ? (
              <p className="text-sm text-ink-3">Nothing needs a vote right now.</p>
            ) : (
              <ul className="divide-y divide-rule">
                {toReview.map(b => <BountyRow key={b.id} bounty={b} />)}
              </ul>
            )}
          </Section>

          {voted.length > 0 && (
            <Section title="Your unsettled votes" aside={voted.length}>
              <ul className="divide-y divide-rule">
                {voted.map(b => <BountyRow key={b.id} bounty={b} />)}
              </ul>
            </Section>
          )}
        </div>

        <aside className="space-y-6">
          <Panel title={account ? 'Your stake' : 'Become a validator'}>
            {!wallet ? (
              <>
                <p className="mb-4 text-sm text-ink-2">Connect a wallet to stake and vote.</p>
                <WalletMultiButton />
              </>
            ) : accountLoading ? (
              <Skeleton className="h-24" />
            ) : (
              <div className="space-y-4">
                <Field
                  label="Amount"
                  htmlFor="stake"
                  hint={account ? `${formatSol(account.available)} can be withdrawn` : `Minimum ${MIN_VALIDATOR_STAKE_SOL} SOL`}
                >
                  <input
                    id="stake"
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.25"
                    value={amount}
                    onChange={e => setAmount(e.target.value)}
                    aria-describedby="stake-hint"
                    className="input font-mono"
                  />
                </Field>
                <div className="flex gap-2">
                  <Button className="flex-1" loading={busy === 'deposit'} disabled={!canDeposit || busy !== null} onClick={() => change('deposit')}>
                    Deposit
                  </Button>
                  {account && (
                    <Button
                      className="flex-1"
                      variant="secondary"
                      loading={busy === 'withdraw'}
                      disabled={!canWithdraw || busy !== null}
                      onClick={() => change('withdraw')}
                    >
                      Withdraw
                    </Button>
                  )}
                </div>
              </div>
            )}
          </Panel>

          <Panel title="How it works">
            <ul className="list-disc space-y-2 pl-4 text-sm text-ink-2">
              <li>The first {VOTES_REQUIRED} validators to vote decide each verdict.</li>
              <li>An AI check then confirms the majority, or passes the case to a person.</li>
              <li>
                Validators who voted with the final result share the {REVIEW_FEE * 100}% review fee and the penalties.
              </li>
              <li>Each vote against the final result costs {formatSol(VOTE_PENALTY_SOL)}.</li>
              <li>You can withdraw any stake that isn't locked in an open vote.</li>
            </ul>
          </Panel>
        </aside>
      </div>

      <DevnetHelp className="mt-12" />
    </Container>
  );
};

export default ValidatorsPage;
