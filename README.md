# Project Breeze (`BreezePool.sol`)

> **Pharos Atlantic Sponsored Transaction Quota Protection Challenge — Track 1 (Sponsor Policy Contract)**
> Network: Pharos Atlantic Testnet (`v0.19.0`, Chain ID `688689`, gas token `PROS`)

## Problem Statement

Pharos native `0x53` sponsorship enforces a high per-sponsor water-level floor in `SponsorRegistry` (`0x6971878D08a820dCd2ac83a879752788aDE4F6C5`) — roughly **200 PROS** at a `10 gwei` gas-price cap (or **400 PROS** at `20 gwei`). Independent dApps and AI agent teams cannot each lock hundreds of PROS just to sponsor small per-user gas budgets.

## Solution: `BreezePool.sol`

[`contracts/src/BreezePool.sol`](./contracts/src/BreezePool.sol) is a **parallel-safe, multi-tenant `ISponsor` policy contract** (`0x1e0cf379`) that clears the `SponsorRegistry` water-level floor once and allows independent apps ("tenants") to share the vault with:

- **Hard on-chain budget isolation & floor protection:** Each tenant has generation-scoped `tenantUnallocatedWei`, `senderBudgetWei`, and sharded `bucketBudgetWei`. Tenants can fund their own share via `fundTenant(tenantId)` (forwarded directly to `registry.lockFor`) or receive solvency-checked vault credits via `creditTenantFromVault(tenantId, amountWei)`. A protected `vaultFloorWei` reserves the `SponsorRegistry` water-level floor (`W`) so tenant spending cannot halt sponsorship for other tenants, while permissionless `sync(tenantId, senders, buckets)` reconciles `willPay` spending into `totalOutstandingWei` without adding shared writes to `willPay`.
- **Two deterministic authorization modes (fixed-length binary `payerData`, zero `abi.decode`):**
  - **Mode `0x00` — Per-Sender Budget (`33 bytes`):** `bytes1(0x00) || bytes32(tenantId)`. Deducts `uint256(ctx.gasLimit) * ctx.maxFeePerGas` directly from `_senderBudgetWei[vaultGeneration][tenantId][msg.sender]`.
  - **Mode `0x01` — Sharded EIP-712 Voucher (`162 bytes`):** `bytes1(0x01) || bytes32(tenantId) || uint64(epoch) || uint64(voucherMaxGasLimit) || uint128(voucherMaxFeePerGas) || bytes32(salt) || bytes65(signature)`. Verifies a low-`s` EIP-712 signature from `tenant.voucherSigner` (bound to `tenantId`, `sender`, `target`, `selector`, `uint64 maxGasLimit`, `uint128 maxFeePerGas`, `epoch`, and `salt`), checks `usedVoucher[tenantId][digest]`, and deducts from the sender's sharded bucket `_bucketBudgetWei[vaultGeneration][tenantId][uint160(msg.sender) % tenant.numBuckets]` (`1 <= numBuckets <= 64`). Revocation is deterministic via `bumpTenantEpoch(tenantId)` (and automatically on `setVoucherSigner`) — never `block.timestamp`.

---

## `willPay` Protocol Safety Summary

Every path inside `willPay(PaymentContext calldata ctx)` and `_evaluate(...)` strictly enforces Pharos native `0x53` invariants:

1. **Identity Binding:** Checks `ctx.sender == msg.sender` first inside `willPay`; returns `false` immediately on mismatch.
2. **Clean Decline (`false`, Never Revert):** Policy rejections and arbitrary/malformed `payerData` are parsed via bounds-checked calldata slicing (zero `abi.decode`) and return plain `false` with **0 storage writes**.
3. **Strict Determinism:** **Zero** reads of `block.timestamp`, `block.number`, `blockhash`, or `block.basefee`, and **zero** external calls inside `willPay` or `_evaluate` (only `block.chainid` is read for chain-ID and EIP-712 domain binding).
4. **Explicit ERC-165 Support:** `supportsInterface(bytes4)` returns `true` for `0x01ffc9a7` (`IERC165`) and `0x1e0cf379` (`ISponsor.willPay.selector`), and `false` for `0xffffffff` and all other IDs.
5. **Upfront Gas Reservation:** Reserves `uint256(ctx.gasLimit) * ctx.maxFeePerGas` upfront (declining zero-fee or zero-gas transactions with `Decision.ZeroReservation`) and enforces both tenant-level caps and Mode `0x01` voucher caps.
6. **Role, Custody & Vault Safety:**
   - **Deploys paused (`paused = true`)** so `setVaultMaxGasPrice`, `setVaultFloor`, and tenant policies are configured before sponsorship opens.
   - **Two-step ownership transfer (`transferOwnership` + `acceptOwnership`)** prevents accidental loss of vault control.
   - **`operator`** can trigger emergency global pause (`setPaused(true)`) only; cannot unpause or withdraw vault funds.
   - **Trusted-Operator Exit Custody:** **`owner`** (recommended: multisig/timelock) alone can unpause globally or call `SponsorRegistry` exit functions (`requestVaultExit`, `claimVaultExit`, `sweep`). Tenants can never trigger a registry withdrawal that would halt sponsorship for other tenants. Because `SponsorRegistry.withdraw(amount)` requires withdrawing the full locked balance (including tenant `fundTenant` deposits), `requestVaultExit()` atomically pauses sponsorship, increments `vaultGeneration` (clearing all stale prior-generation tenant budgets), and resets `totalOutstandingWei = 0`. While an exit is pending, `fundTenant`, `creditTenantFromVault`, and `setPaused(false)` revert with `VaultExitPending`. There is no on-chain tenant refund queue; any post-exit refund of unused tenant deposits after `claimVaultExit` and `sweep` is settled off-chain by the trusted owner.

---

## Parallel Write-Set Summary

Verified in Foundry using `vm.record()` and `vm.accesses(address(pool))` ([`contracts/test/BreezePool.t.sol`](./contracts/test/BreezePool.t.sol)):

| Execution Path             | Storage Slots Written in `willPay` | Exact Slots Written                                                        |     Cross-Sender / Cross-Tenant Overlap     | Measured `willPay` Gas |
| :------------------------- | :--------------------------------: | :------------------------------------------------------------------------- | :-----------------------------------------: | :--------------------: |
| **Mode `0x00` (Approved)** |               **1**                | `_senderBudgetWei[gen][tenantId][msg.sender]`                              |   **0** (all senders & tenants disjoint)    |       `~55,725`        |
| **Mode `0x01` (Approved)** |               **2**                | `_bucketBudgetWei[gen][tenantId][bucket]`, `usedVoucher[tenantId][digest]` | **0** (distinct buckets & tenants disjoint) |       `~89,077`        |
| **Any Decline**            |               **0**                | None (returns `false` cleanly)                                             |                    **0**                    |           —            |

All metering telemetry is emitted via `TenantQuotaReserved(tenantId, sender, nonce, mode, reservedWei, remainingWei)`, avoiding shared counters in the parallel write set.

---

## Quickstart & Verification (`contracts/`)

### 1. Run Unit, Parallel Write-Set & Fuzz Tests

```bash
cd contracts
forge build
forge test -vv
```

Expected result: 31 passed, 0 failed, 0 skipped across BreezePoolTest (20 unit, fuzz & vm.record() parallel write-set tests), AuditPoCTest (10 security regression & lifecycle fuzz tests), and BreezePoolInvariantTest (256-run / 128,000-call stateful solvency invariants).

### 2. Deploy on Pharos Atlantic Testnet

Note: Pharos Atlantic RPC requires --fork-state-by-number for Foundry fork simulation because it does not serve state queries by blockHash.

```bash
cd contracts
export DEPLOYER=$(cast wallet address --private-key "$PRIVATE_KEY")
export OPERATOR_ADDRESS="$DEPLOYER"

# Dry-run simulation (0 broadcasts)
forge script script/DeployBreezePool.s.sol \
  --rpc-url [https://atlantic.dplabs-internal.com](https://atlantic.dplabs-internal.com) \
  --sender "$DEPLOYER" \
  --fork-state-by-number

# Live broadcast (deploys paused = true, sets 10 gwei cap and 200 PROS vault floor)
forge script script/DeployBreezePool.s.sol \
  --rpc-url "$PHAROS_RPC_URL" \
  --private-key "$PRIVATE_KEY" \
  --sender "$DEPLOYER" \
  --fork-state-by-number \
  --broadcast
```

## Live Atlantic Deployment & Boundary Proofs

**BreezePool (Pharos Atlantic Testnet, Chain ID 688689):** `0x0882Ee43feDD1B7f56A6AB548023c81AFa580164`

### PharosScan Verified Source

https://atlantic.pharosscan.xyz/address/0x0882Ee43feDD1B7f56A6AB548023c81AFa580164

### Owner / Operator

`0x4FBFA6Eb8C7E28852990BAcb2fDCCdd30b260d33`

### Vault Configuration

- **Max gas price:** 10 gwei (`10_000_000_000` wei)
- **Vault floor:** 200 PROS
- **Status:** Paused (`awaiting Track 1 funding before unpause`)

### Live Boundary Verification Proof

Generated via `scripts/verify-boundaries.ts --target=breeze --broadcast` (`SUBMISSION_PROOF.md`) or `--target=challenge` as fallback.

## Repository Layout

- **`contracts/`** — Foundry project containing `src/ISponsor.sol`, `src/BreezePool.sol`, `test/BreezePool.t.sol`, `test/AuditPoC.t.sol`, and `script/DeployBreezePool.s.sol`.
- **`sdk/`** — `@breeze/sdk` v0.1: verified `0x53` RLP codec (`tx0x53.ts`), BreezePool Mode `0x00`/`0x01` encoders and EIP-712 voucher signer (`breezePool.ts`), and receipt attribution (`attribution.ts` with Audit L4 non-`0x53` guard decoding `TenantQuotaReserved` and `QuotaReserved`).
- **`scripts/`** — Reproducible boundary verification (`verify-boundaries.ts` supporting `--target=breeze` and `--target=challenge`, defaulting strictly to `--dry-run`) and Step 1 `warmup.ts`.
