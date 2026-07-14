#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONTRACTS_DIR="$ROOT_DIR/contracts"
OUTPUT_PATH="${MATCHSEAL_ANVIL_OUTPUT:-$ROOT_DIR/artifacts/anvil-golden-flow.json}"
PORT="${MATCHSEAL_ANVIL_PORT:-8547}"
RPC_URL="http://127.0.0.1:$PORT"

export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="$NO_PROXY"

for command in anvil forge cast curl jq lsof; do
  if ! command -v "$command" >/dev/null 2>&1; then
    printf 'Required command is unavailable: %s\n' "$command" >&2
    exit 1
  fi
done

ORGANIZER="0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
REFEREE="0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
HOME_CAPTAIN="0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"
AWAY_CAPTAIN="0x90F79bf6EB2c4f870365E785982E1f101E93b906"
FEE_UNITS=1000000

ANVIL_LOG="$(mktemp -t matchseal-anvil.XXXXXX.log)"
ANVIL_PID=""
cleanup() {
  if [[ -n "$ANVIL_PID" ]]; then
    kill "$ANVIL_PID" >/dev/null 2>&1 || true
    wait "$ANVIL_PID" >/dev/null 2>&1 || true
  fi
  rm -f "$ANVIL_LOG"
}
trap cleanup EXIT

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t | grep -q .; then
  printf 'Refusing to use occupied TCP port %s.\n' "$PORT" >&2
  exit 1
fi

anvil --host 127.0.0.1 --port "$PORT" --chain-id 31337 --silent >"$ANVIL_LOG" 2>&1 &
ANVIL_PID=$!
ANVIL_READY=false
for _ in $(seq 1 50); do
  if ! kill -0 "$ANVIL_PID" >/dev/null 2>&1; then
    printf 'Anvil exited before becoming ready.\n' >&2
    sed -n '1,20p' "$ANVIL_LOG" >&2
    exit 1
  fi
  if lsof -nP -a -p "$ANVIL_PID" -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 && \
    curl -fsS -X POST -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC_URL" >/dev/null 2>&1; then
    ANVIL_READY=true
    break
  fi
  sleep 0.1
done
if [[ "$ANVIL_READY" != "true" ]]; then
  printf 'Anvil did not become ready at %s.\n' "$RPC_URL" >&2
  exit 1
fi

CHAIN_ID="$(cast chain-id --rpc-url "$RPC_URL")"
if [[ "$CHAIN_ID" != "31337" ]]; then
  printf 'Unexpected Anvil chain id: %s\n' "$CHAIN_ID" >&2
  exit 1
fi

TOKEN_DEPLOY_JSON="$(cd "$CONTRACTS_DIR" && forge create src/MockUSDT.sol:MockUSDT \
  --rpc-url "$RPC_URL" --unlocked --from "$ORGANIZER" --broadcast --json)"
TOKEN_ADDRESS="$(jq -r '.deployedTo' <<<"$TOKEN_DEPLOY_JSON")"
TOKEN_DEPLOY_TX="$(jq -r '.transactionHash' <<<"$TOKEN_DEPLOY_JSON")"

LATEST_TIMESTAMP_HEX="$(cast block latest --rpc-url "$RPC_URL" --json | jq -r '.timestamp')"
LATEST_TIMESTAMP="$(cast to-dec "$LATEST_TIMESTAMP_HEX")"
DISPUTE_DEADLINE=$((LATEST_TIMESTAMP + 3600))
RESOLUTION_DEADLINE=$((LATEST_TIMESTAMP + 7200))
FIXTURE_ID="$(cast keccak 'matchseal-anvil-fixture')"
FIXTURE_CONFIG_HASH="$(cast keccak 'matchseal-anvil-config')"
REPORT_HASH="$(cast keccak 'matchseal-anvil-report')"
REASON_HASH="$(cast keccak 'matchseal-anvil-dispute')"

VAULT_DEPLOY_JSON="$(cd "$CONTRACTS_DIR" && forge create src/MatchVault.sol:MatchVault \
  --rpc-url "$RPC_URL" --unlocked --from "$ORGANIZER" --broadcast --json \
  --constructor-args "$TOKEN_ADDRESS" "$ORGANIZER" "$REFEREE" "$HOME_CAPTAIN" "$AWAY_CAPTAIN" \
  "$FIXTURE_ID" "$FIXTURE_CONFIG_HASH" "$FEE_UNITS" "$DISPUTE_DEADLINE" "$RESOLUTION_DEADLINE")"
VAULT_ADDRESS="$(jq -r '.deployedTo' <<<"$VAULT_DEPLOY_JSON")"
VAULT_DEPLOY_TX="$(jq -r '.transactionHash' <<<"$VAULT_DEPLOY_JSON")"

send_tx() {
  local from="$1"
  shift
  cast send "$@" --rpc-url "$RPC_URL" --unlocked --from "$from" --json | jq -r '.transactionHash'
}

MINT_TX="$(send_tx "$ORGANIZER" "$TOKEN_ADDRESS" 'mint(address,uint256)' "$ORGANIZER" "$FEE_UNITS")"
APPROVE_TX="$(send_tx "$ORGANIZER" "$TOKEN_ADDRESS" 'approve(address,uint256)' "$VAULT_ADDRESS" "$FEE_UNITS")"
FUND_TX="$(send_tx "$ORGANIZER" "$VAULT_ADDRESS" 'fund()')"
REPORT_TX="$(send_tx "$REFEREE" "$VAULT_ADDRESS" 'proposeReport(bytes32)' "$REPORT_HASH")"
DISPUTE_TX="$(send_tx "$HOME_CAPTAIN" "$VAULT_ADDRESS" 'openDispute(bytes32)' "$REASON_HASH")"

cast rpc evm_setNextBlockTimestamp "$DISPUTE_DEADLINE" --rpc-url "$RPC_URL" >/dev/null
cast rpc evm_mine --rpc-url "$RPC_URL" >/dev/null
RESOLVE_TX="$(send_tx "$ORGANIZER" "$VAULT_ADDRESS" 'resolveDispute(bool,bytes32)' true "$REASON_HASH")"

verified_receipt() {
  local label="$1"
  local transaction_hash="$2"
  local expected_from="$3"
  local expected_to="$4"
  local expected_contract="$5"
  local receipt
  receipt="$(cast receipt "$transaction_hash" --rpc-url "$RPC_URL" --json)"
  if ! jq -e \
    --arg tx "$transaction_hash" \
    --arg from "$expected_from" \
    --arg to "$expected_to" \
    --arg contract "$expected_contract" \
    '(.status == "0x1") and
     ((.transactionHash | ascii_downcase) == ($tx | ascii_downcase)) and
     (.blockHash | type == "string" and test("^0x[0-9a-fA-F]{64}$")) and
     (.blockNumber != null) and
     ((.from | ascii_downcase) == ($from | ascii_downcase)) and
     (if $to == "" then .to == null else (.to | ascii_downcase) == ($to | ascii_downcase) end) and
     (if $contract == "" then .contractAddress == null
      else (.contractAddress | ascii_downcase) == ($contract | ascii_downcase) end)' \
    <<<"$receipt" >/dev/null; then
    printf 'Receipt validation failed: %s\n' "$label" >&2
    exit 1
  fi
  jq -c '{ transactionHash, status, blockHash, blockNumber, gasUsed, from, to, contractAddress }' <<<"$receipt"
}

TOKEN_DEPLOY_RECEIPT="$(verified_receipt tokenDeploy "$TOKEN_DEPLOY_TX" "$ORGANIZER" "" "$TOKEN_ADDRESS")"
VAULT_DEPLOY_RECEIPT="$(verified_receipt vaultDeploy "$VAULT_DEPLOY_TX" "$ORGANIZER" "" "$VAULT_ADDRESS")"
MINT_RECEIPT="$(verified_receipt mint "$MINT_TX" "$ORGANIZER" "$TOKEN_ADDRESS" "")"
APPROVE_RECEIPT="$(verified_receipt approve "$APPROVE_TX" "$ORGANIZER" "$TOKEN_ADDRESS" "")"
FUND_RECEIPT="$(verified_receipt fund "$FUND_TX" "$ORGANIZER" "$VAULT_ADDRESS" "")"
REPORT_RECEIPT="$(verified_receipt proposeReport "$REPORT_TX" "$REFEREE" "$VAULT_ADDRESS" "")"
DISPUTE_RECEIPT="$(verified_receipt openDispute "$DISPUTE_TX" "$HOME_CAPTAIN" "$VAULT_ADDRESS" "")"
RESOLVE_RECEIPT="$(verified_receipt resolveDispute "$RESOLVE_TX" "$ORGANIZER" "$VAULT_ADDRESS" "")"

FUNDED="$(cast call "$VAULT_ADDRESS" 'funded()(bool)' --rpc-url "$RPC_URL")"
DISPUTED="$(cast call "$VAULT_ADDRESS" 'disputed()(bool)' --rpc-url "$RPC_URL")"
SETTLED="$(cast call "$VAULT_ADDRESS" 'settled()(bool)' --rpc-url "$RPC_URL")"
REFUNDED="$(cast call "$VAULT_ADDRESS" 'refunded()(bool)' --rpc-url "$RPC_URL")"
REFEREE_BALANCE="$(cast call "$TOKEN_ADDRESS" 'balanceOf(address)(uint256)' "$REFEREE" --rpc-url "$RPC_URL" | awk '{print $1}')"
VAULT_BALANCE="$(cast call "$TOKEN_ADDRESS" 'balanceOf(address)(uint256)' "$VAULT_ADDRESS" --rpc-url "$RPC_URL" | awk '{print $1}')"
RUNTIME_CODE="$(cast code "$VAULT_ADDRESS" --rpc-url "$RPC_URL")"
RUNTIME_CODE_HASH="$(cast keccak "$RUNTIME_CODE")"

if [[ "$FUNDED" != "true" || "$DISPUTED" != "true" || "$SETTLED" != "true" || "$REFUNDED" != "false" || \
  "$REFEREE_BALANCE" != "$FEE_UNITS" || "$VAULT_BALANCE" != "0" ]]; then
  printf 'Golden flow invariant failed.\n' >&2
  exit 1
fi

mkdir -p "$(dirname "$OUTPUT_PATH")"
jq -n \
  --arg generatedAt "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" \
  --arg tokenAddress "$TOKEN_ADDRESS" \
  --arg vaultAddress "$VAULT_ADDRESS" \
  --arg organizer "$ORGANIZER" \
  --arg referee "$REFEREE" \
  --arg homeCaptain "$HOME_CAPTAIN" \
  --arg awayCaptain "$AWAY_CAPTAIN" \
  --arg fixtureId "$FIXTURE_ID" \
  --arg fixtureConfigHash "$FIXTURE_CONFIG_HASH" \
  --arg reportHash "$REPORT_HASH" \
  --arg reasonHash "$REASON_HASH" \
  --arg runtimeCodeHash "$RUNTIME_CODE_HASH" \
  --argjson tokenDeploy "$TOKEN_DEPLOY_RECEIPT" \
  --argjson vaultDeploy "$VAULT_DEPLOY_RECEIPT" \
  --argjson mint "$MINT_RECEIPT" \
  --argjson approve "$APPROVE_RECEIPT" \
  --argjson fund "$FUND_RECEIPT" \
  --argjson proposeReport "$REPORT_RECEIPT" \
  --argjson openDispute "$DISPUTE_RECEIPT" \
  --argjson resolveDispute "$RESOLVE_RECEIPT" \
  --argjson chainId "$CHAIN_ID" \
  --argjson feeUnits "$FEE_UNITS" \
  --argjson disputeDeadline "$DISPUTE_DEADLINE" \
  --argjson resolutionDeadline "$RESOLUTION_DEADLINE" \
  '{
    schemaVersion: 1,
    provenance: "local-anvil-only",
    isPublicTestnet: false,
    generatedAt: $generatedAt,
    chainId: $chainId,
    contracts: { tokenAddress: $tokenAddress, vaultAddress: $vaultAddress, runtimeCodeHash: $runtimeCodeHash },
    participants: { organizer: $organizer, referee: $referee, homeCaptain: $homeCaptain, awayCaptain: $awayCaptain },
    fixture: {
      fixtureId: $fixtureId,
      fixtureConfigHash: $fixtureConfigHash,
      reportHash: $reportHash,
      reasonHash: $reasonHash,
      feeUnits: $feeUnits,
      disputeDeadline: $disputeDeadline,
      resolutionDeadline: $resolutionDeadline
    },
    transactions: {
      tokenDeploy: $tokenDeploy,
      vaultDeploy: $vaultDeploy,
      mint: $mint,
      approve: $approve,
      fund: $fund,
      proposeReport: $proposeReport,
      openDispute: $openDispute,
      resolveDispute: $resolveDispute
    },
    finalState: {
      funded: true,
      disputed: true,
      settled: true,
      refunded: false,
      refereeTokenBalance: $feeUnits,
      vaultTokenBalance: 0
    }
  }' >"$OUTPUT_PATH"

printf '%s\n' "$OUTPUT_PATH"
