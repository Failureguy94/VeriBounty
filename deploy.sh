#!/bin/bash
# VeriBounty Devnet Deployment / Upgrade Script
# Run from the repo root: bash deploy.sh
#
# Builds the program, upgrades it in place on devnet (same program ID), and
# copies the fresh IDL into the frontend and backend.

set -euo pipefail

# Solana only accepts SBPF v3 programs, which needs Solana CLI 4.3+ and the
# separate `cargo-build-sbf` crate. Use a side-by-side install if there is one.
SOLANA_TOOLS="${SOLANA_TOOLS:-$HOME/.local/share/solana/install/releases/4.5.2/solana-release/bin}"
[ -d "$SOLANA_TOOLS" ] && export PATH="$SOLANA_TOOLS:$PATH"
if ! cargo-build-sbf --help 2>&1 | grep -q 'v3'; then
  echo "❌ cargo-build-sbf is too old to build SBPF v3. See \"Test and deploy\" in README.md."
  exit 1
fi

PROGRAM_ID="36aWnuK3fcbHBXhuSDZcEwgnZhgcQKdB9Drgkj8twUMW"
KEYPAIR="$HOME/.config/solana/id.json"
PROGRAM_KEYPAIR="target/deploy/veri_bounty-keypair.json"
SO="target/deploy/veri_bounty.so"
URL="devnet"

echo "═══════════════════════════════════════════"
echo "  VeriBounty – Solana Devnet Deployment"
echo "═══════════════════════════════════════════"

# 1. Wallet (must be the program's upgrade authority for upgrades)
if [ ! -f "$KEYPAIR" ]; then
  echo "❌ No wallet at $KEYPAIR. Create one with: solana-keygen new -o $KEYPAIR"
  exit 1
fi
solana config set --url "$URL" --keypair "$KEYPAIR" > /dev/null
echo "📍 Wallet:  $(solana-keygen pubkey "$KEYPAIR")"
echo "💰 Balance: $(solana balance)"

# 2. Always rebuild so the deployed binary matches the source
echo ""
echo "🔨 Building program..."
cargo-build-sbf --manifest-path programs/veri_bounty/Cargo.toml --arch v3 --sbf-out-dir target/deploy
if ! readelf -h "$SO" | grep -q 'Flags:.*0x3'; then
  echo "❌ $SO is not SBPF v3; the network would reject it after a full upload."
  exit 1
fi
# Anchor 0.30.1 builds the IDL with the default `nightly`, whose proc_macro no
# longer has `SourceFile`. Use the repo's pinned toolchain with nightly features.
echo "📄 Building IDL..."
(cd programs/veri_bounty && RUSTUP_TOOLCHAIN=1.79.0 RUSTC_BOOTSTRAP=1 \
  anchor idl build -o ../../target/idl/veri_bounty.json -t ../../target/types/veri_bounty.ts)

if [ "$(solana-keygen pubkey "$PROGRAM_KEYPAIR")" != "$PROGRAM_ID" ]; then
  echo "❌ $PROGRAM_KEYPAIR does not match $PROGRAM_ID"
  exit 1
fi

SO_SIZE=$(stat -c %s "$SO")

# 3. Balance check: deploying writes the binary to a temporary buffer account
#    whose rent is refunded afterwards, so we need roughly rent(SO_SIZE) plus
#    margin for fees and a possible (non-refundable) program extend.
NEEDED_SOL=$(solana rent "$SO_SIZE" --output json | python3 -c 'import json,sys; print(round(json.load(sys.stdin)["rentExemptMinimumLamports"]/1e9 * 1.2 + 0.05, 3))')
BALANCE_SOL=$(solana balance | awk '{print $1}')
if python3 -c "import sys; sys.exit(0 if $BALANCE_SOL >= $NEEDED_SOL else 1)"; then
  echo "✅ Balance OK (need ~${NEEDED_SOL} SOL)"
else
  echo "❌ Need ~${NEEDED_SOL} SOL, have ${BALANCE_SOL} SOL."
  echo "   Get devnet SOL at https://faucet.solana.com and re-run."
  exit 1
fi

# 4. If this is an upgrade and the new binary is larger, extend the program first
if solana program show "$PROGRAM_ID" > /dev/null 2>&1; then
  CURRENT_LEN=$(solana program show "$PROGRAM_ID" --output json | python3 -c 'import json,sys; print(json.load(sys.stdin)["dataLen"])')
  if [ "$SO_SIZE" -gt "$CURRENT_LEN" ]; then
    EXTRA=$((SO_SIZE - CURRENT_LEN))
    echo "📏 Extending program data by $EXTRA bytes..."
    solana program extend "$PROGRAM_ID" "$EXTRA"
  fi
fi

# 5. Deploy / upgrade
echo ""
echo "🚀 Deploying to Devnet..."
# Upload to a buffer whose key we keep, so running the script again after an
# interruption resumes the upload instead of stranding the buffer's rent.
BUFFER_KEYPAIR="target/deploy/upload-buffer-keypair.json"
[ -f "$BUFFER_KEYPAIR" ] || solana-keygen new --no-bip39-passphrase --silent -o "$BUFFER_KEYPAIR" > /dev/null
solana program deploy --buffer "$BUFFER_KEYPAIR" --program-id "$PROGRAM_KEYPAIR" \
  --with-compute-unit-price 10000 --max-sign-attempts 20 "$SO"
rm -f "$BUFFER_KEYPAIR"

# 6. Ship the IDL to the frontend and backend
cp target/idl/veri_bounty.json app/src/lib/veri_bounty_idl.json
cp target/idl/veri_bounty.json backend/src/idl/veri_bounty.json
echo "📄 Copied IDL → app/src/lib and backend/src/idl"

# 7. Keep the validator pool above the rent minimum, so rounding dust can never
#    block the last withdrawal, and give the AI auditor SOL for transaction fees.
top_up() { # address, minimum SOL, label
  local have
  have=$(solana balance "$1" 2>/dev/null | awk '{print $1}')
  if python3 -c "import sys; sys.exit(0 if ${have:-0} < $2 else 1)"; then
    echo "💧 Funding $3 with $2 SOL"
    solana transfer --allow-unfunded-recipient "$1" "$2" > /dev/null
  fi
}
top_up "$(solana find-program-derived-address "$PROGRAM_ID" string:validator_pool | awk '{print $1}')" 0.01 "validator pool"
AUDITOR=$(grep -A0 'TRUSTED_AUDITOR' programs/veri_bounty/src/lib.rs | grep -o 'pubkey!("[^"]*' | cut -d'"' -f2)
top_up "$AUDITOR" 0.1 "AI auditor"

echo ""
echo "✅ Program deployed!"
echo "   Explorer: https://explorer.solana.com/address/$PROGRAM_ID?cluster=devnet"
