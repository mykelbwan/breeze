# Project Breeze — Boundary Verification Proof (`--target=challenge`)

- **Generated At:** `2026-12-11T09:32:49.246Z`
- **Mode:** `LIVE BROADCAST`
- **Network:** Pharos Atlantic Testnet (`v0.19.0`, Chain ID `688689`, token `PROS`)
- **Sponsor Target:** `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` ([PharosScan](https://atlantic.pharosscan.xyz/address/0xfa219F1493D5ee63cEbC266327E40F0A299D431B))
- **SponsorRegistry:** `0x6971878d08a820dcd2ac83a879752788ade4f6c5`
- **ReferenceApp:** `0x8c8bd92385a2945b1c9dc3e6e33b4b24e09c0983`

## 1. Initial Pool & Account Snapshots

- **Snapshot Block:** `34401516`
- **Registry Locked Balance:** `409.995855267 PROS`
- **Registry Max Gas Price:** `20 gwei`
- **Sponsor Paused:** `false`

| Account | Address | Initial Balance (PROS) | Nonce | Initial Remaining Quota (PROS) |
| --- | --- | --- | --- | --- |
| Account A | `0xF93d65e98210446D2719d56d2D038E224e8C5a0f` | `0.019979` | `1` | `0.02` |
| Account B | `0xf8f108FD9bCbe146121f74a3d5aD00bDCcFf3109` | `0.019979` | `1` | `0.01` |
| Account C | `0xcEA4AeC23864D15925D489f294b1e0D66D4228c5` | `0.019979` | `1` | `0` |

## 2. Boundary Step Results & Policy Previews

| Step | Sender | Kind | Call | Policy Preview (`checkPayment`) | Outcome | Before/After Block | Quota Δ (PROS) | Tx Link / Rejection |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **A1** (Account C Unauthorized / Zero-Budget Probe) | Account C | `0x53` | `ReferenceApp.run(1)` | `InsufficientBudget` (code 9) | `INCLUDED` | `34401516 -> 34401524` | `0` | [`0xf85ec70b…9bc9b4`](https://atlantic.pharosscan.xyz/tx/0xf85ec70b6987683f9cad0bdfc9b5ff10db25b82b0844c67b02b0dc87bf9bc9b4) |
| **A2** (Account A Disallowed Selector (ping)) | Account A | `0x53` | `ReferenceApp.ping()` | `WrongSelector` (code 7) | `INCLUDED` | `34401534 -> 34401537` | `0` | [`0xb572b466…f28c76`](https://atlantic.pharosscan.xyz/tx/0xb572b466059ffd7e6a9367e8c1f4056bbc277caf98e637186122acfc9cf28c76) |
| **B1** (Account A Sponsored Success) | Account A | `0x53` | `ReferenceApp.run(1)` | `Approved` (code 0) | `INCLUDED` | `34401547 -> 34401551` | `-0.0012` | [`0x245bdc07…ce07fc`](https://atlantic.pharosscan.xyz/tx/0x245bdc07f54ed58dd0112743c8b5fb08ed02edd410018f081fe27a4ee1ce07fc) |
| **B2** (Account A Approved App Revert (ZeroInput)) | Account A | `0x53` | `ReferenceApp.run(0) [ZeroInput revert]` | `Approved` (code 0) | `INCLUDED` | `34401560 -> 34401562` | `-0.0012` | [`0x9e3fedb0…7dac4d`](https://atlantic.pharosscan.xyz/tx/0x9e3fedb004cb3af028a148b0268883128727376d068951b90c1c3593337dac4d) |
| **B3** (Account A Direct Non-0x53 Self-Paid Call) | Account A | `direct` | `ReferenceApp.ping() [direct EIP-1559]` | — (direct) | `INCLUDED` | `34401572 -> 34401575` | `0` | [`0xe671f448…c1ef30`](https://atlantic.pharosscan.xyz/tx/0xe671f4482e89dd12d26b6238f2b367f8e5171bac93b9d8cd5b8fd3879ec1ef30) |
| **CTRL_B** (Account B Clean Control Sponsored Tx) | Account B | `0x53` | `ReferenceApp.run(1)` | `Approved` (code 0) | `INCLUDED` | `34401586 -> 34401591` | `-0.0012` | [`0x62e92e33…3930f6`](https://atlantic.pharosscan.xyz/tx/0x62e92e33f64af8bff44feade848cdbf8be1d6fbd836b81b0be4440e7063930f6) |

## 3. On-Chain Fee & Quota Attribution Table (Audit L4 Verified)

| Tx Hash | Type | Classification | Block | Payer | Gas Fee (PROS) | Sender Δ (PROS) | Sponsor Pool Δ (PROS) | Quota Δ (PROS) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [`0xf85ec70b…9bc9b4`](https://atlantic.pharosscan.xyz/tx/0xf85ec70b6987683f9cad0bdfc9b5ff10db25b82b0844c67b02b0dc87bf9bc9b4) | `0x53` | `SENDER_PAID_REJECTED_OR_DIRECT` | `34401524` | `0xfa219f14…9d431b` | `0.000028612` | `-0.000028612` | `0` | `0` |
| [`0xb572b466…f28c76`](https://atlantic.pharosscan.xyz/tx/0xb572b466059ffd7e6a9367e8c1f4056bbc277caf98e637186122acfc9cf28c76) | `0x53` | `SENDER_PAID_REJECTED_OR_DIRECT` | `34401537` | `0xfa219f14…9d431b` | `0.000027983` | `-0.000027983` | `0` | `0` |
| [`0x245bdc07…ce07fc`](https://atlantic.pharosscan.xyz/tx/0x245bdc07f54ed58dd0112743c8b5fb08ed02edd410018f081fe27a4ee1ce07fc) | `0x53` | `SPONSOR_PAID_SUCCESS` | `34401551` | `0xfa219f14…9d431b` | `0.000034266` | `0` | `-0.000034266` | `-0.0012` |
| [`0x9e3fedb0…7dac4d`](https://atlantic.pharosscan.xyz/tx/0x9e3fedb004cb3af028a148b0268883128727376d068951b90c1c3593337dac4d) | `0x53` | `SPONSOR_PAID_APP_REVERT` | `34401562` | `0xfa219f14…9d431b` | `0.000034233` | `0` | `-0.000034233` | `-0.0012` |
| [`0xe671f448…c1ef30`](https://atlantic.pharosscan.xyz/tx/0xe671f4482e89dd12d26b6238f2b367f8e5171bac93b9d8cd5b8fd3879ec1ef30) | `0x2` | `SENDER_PAID_REJECTED_OR_DIRECT` | `34401575` | — (Sender) | `0.000021208` | `-0.000021208` | `0` | `0` |
| [`0x62e92e33…3930f6`](https://atlantic.pharosscan.xyz/tx/0x62e92e33f64af8bff44feade848cdbf8be1d6fbd836b81b0be4440e7063930f6) | `0x53` | `SPONSOR_PAID_SUCCESS` | `34401591` | `0xfa219f14…9d431b` | `0.000034266` | `0` | `-0.000034266` | `-0.0012` |

## 4. Protocol Semantics Notes

- **Sponsor Decline vs. Approved App Revert:** A Sponsor Decline (`status: 0x0`, no attributed reservation log, `Quota Δ = 0`) causes the sender to pay gas (or is rejected pre-inclusion). An Approved App Revert (`status: 0x0`, `TenantQuotaReserved` / `QuotaReserved` emitted in a `0x53` tx, `Quota Δ < 0`, `Sender Δ = 0`) deducts the sponsor's upfront gas reservation and settles gas from the sponsor vault.
- **Audit L4 Guard:** Direct non-`0x53` calls to `willPay` are explicitly excluded from sponsored-tx attribution (`quotaLogAttributed = false`, `nonSponsoredDirectWillPayCall = true`).
- **Account B Isolation:** All negative, spoof, and revert probes are blocked from targeting Account B so Account B's clean control transaction remains unaffected.
