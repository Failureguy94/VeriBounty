import toast from 'react-hot-toast';

/** Turn a wallet, program or network error into one readable sentence. */
export function errorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/user rejected/i.test(msg)) return 'Transaction cancelled.';
  if (/insufficient lamports|insufficient funds|no record of a prior credit|custom program error: 0x1$/im.test(msg)) {
    return 'Not enough devnet SOL in your wallet.';
  }
  // Anchor: "AnchorError … Error Message: Voting on this verdict has closed."
  const anchor = msg.match(/Error Message: (.+?)\.?$/m);
  if (anchor) return `${anchor[1]}.`;
  if (/block height exceeded|blockhash not found/i.test(msg)) return 'The transaction expired. Please try again.';
  return msg.split('\n')[0].slice(0, 200) || 'Transaction failed.';
}

/** Run a transaction with progress, success and error toasts. Resolves to whether it worked. */
export async function runTx(pending: string, success: string, action: () => Promise<unknown>): Promise<boolean> {
  const id = toast.loading(pending);
  try {
    await action();
    toast.success(success, { id });
    return true;
  } catch (err) {
    console.error(err);
    toast.error(errorMessage(err), { id, duration: 7000 });
    return false;
  }
}
