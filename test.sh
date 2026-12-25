#!/bin/bash
# Contract tests on a throwaway local validator. Never touches devnet.
# Run from the repo root: bash test.sh   (needs target/idl and target/types; `deploy.sh` creates them)
#
# Builds a separate binary with the `short-window` feature so the 24h review
# window can be tested; target/deploy is left alone.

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
WALLET="${ANCHOR_WALLET:-$HOME/.config/solana/id.json}"
URL="http://127.0.0.1:8899"
WORK=$(mktemp -d)

cargo-build-sbf --manifest-path programs/veri_bounty/Cargo.toml --arch v3 --sbf-out-dir "$WORK/so" --features short-window

solana-test-validator --reset --quiet --ledger "$WORK/ledger" \
  --mint "$(solana-keygen pubkey "$WALLET")" \
  --bpf-program "$PROGRAM_ID" "$WORK/so/veri_bounty.so" > "$WORK/validator.log" 2>&1 &
VALIDATOR=$!
trap 'kill $VALIDATOR 2>/dev/null; wait $VALIDATOR 2>/dev/null; rm -rf "$WORK"' EXIT

for _ in $(seq 60); do
  solana cluster-version --url "$URL" > /dev/null 2>&1 && break
  kill -0 $VALIDATOR 2>/dev/null || { cat "$WORK/validator.log"; exit 1; }
  sleep 0.5
done
sleep 1

export ANCHOR_PROVIDER_URL="$URL" ANCHOR_WALLET="$WALLET" NODE_NO_WARNINGS=1
PIDS=()
for file in veri_bounty validators; do
  npx ts-mocha -p ./tsconfig.json -t 60000 "tests/$file.ts" > "$WORK/$file.log" 2>&1 &
  PIDS+=($!)
done
STATUS=0
for pid in "${PIDS[@]}"; do wait "$pid" || STATUS=1; done
cat "$WORK"/veri_bounty.log "$WORK"/validators.log
exit $STATUS
