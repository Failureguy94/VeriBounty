/** Collapsible steps for people new to Solana devnet. */
const DevnetHelp = ({ className = '' }: { className?: string }) => (
  <details className={`rounded border border-rule bg-surface px-5 py-4 text-sm text-ink-2 ${className}`}>
    <summary className="cursor-pointer font-medium text-ink">New here? Set up a wallet with free test SOL</summary>
    <ol className="mt-3 list-decimal space-y-2 pl-5">
      <li>
        Install <a className="link" href="https://phantom.com/download" target="_blank" rel="noopener noreferrer">Phantom</a> and create a wallet.
      </li>
      <li>In Phantom, open Settings, then Developer Settings, turn on Testnet Mode and choose Solana Devnet.</li>
      <li>
        Copy your address and request SOL from the{' '}
        <a className="link" href="https://faucet.solana.com" target="_blank" rel="noopener noreferrer">Solana faucet</a>. It has no real value.
      </li>
      <li>Come back and connect your wallet.</li>
    </ol>
  </details>
);

export default DevnetHelp;
