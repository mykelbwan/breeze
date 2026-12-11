import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  formatGwei,
  http,
  keccak256,
  toHex,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  attributeTransaction,
  BREEZE_POOL_ABI,
  BREEZE_POOL_ADDRESS,
  CHALLENGE_SPONSOR_ABI,
  CHALLENGE_SPONSOR_ADDRESS,
  checkBreezePayment,
  checkChallengePayment,
  encodeMode0PayerData,
  formatAttributionMarkdown,
  inspectSponsorPool,
  PHAROS_ATLANTIC_CHAIN_ID,
  PHAROS_ATLANTIC_EXPLORER_URL,
  PHAROS_ATLANTIC_RPC_URL,
  pharosAtlanticTestnet,
  REFERENCE_APP_ABI,
  REFERENCE_APP_ADDRESS,
  signAndEncodeSponsoredTx,
  signMode1VoucherPayerData,
  SPONSOR_REGISTRY_ADDRESS,
  TARGETED_SPONSOR_ADDRESS,
  type BreezePaymentPreview,
  type ChallengePaymentPreview,
  type SponsorPaymentContext,
  type TransactionAttributionReport,
} from "@breeze/sdk";

// Prevent Node 24 Happy Eyeballs IPv6 stalls against atlantic.dplabs-internal.com
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(REPO_ROOT, ".env") });
dotenv.config({ path: path.join(__dirname, ".env"), override: true });

// Throwaway deterministic dummy keys used ONLY in --dry-run mode when env keys are unset
const DRY_RUN_DUMMY_KEYS = {
  A: "0x000000000000000000000000000000000000000000000000000000000000a001" as Hex,
  B: "0x000000000000000000000000000000000000000000000000000000000000b002" as Hex,
  C: "0x000000000000000000000000000000000000000000000000000000000000c003" as Hex,
  SIGNER: "0x00000000000000000000000000000000000000000000000000000000000a11ce" as Hex,
};

type TargetMode = "breeze" | "challenge";
type StepOutcome =
  | "DRY_RUN_ONLY"
  | "INCLUDED"
  | "REJECTED_BEFORE_INCLUSION"
  | "INCONCLUSIVE_TIMEOUT";

interface AccountSnapshot {
  label: "A" | "B" | "C";
  address: Address;
  balanceWei: bigint;
  nonce: number;
  remainingQuotaWei: bigint;
}

interface BoundaryStepEvidence {
  stepId: string;
  title: string;
  isNegativeProbe: boolean;
  senderLabel: "A" | "B" | "C";
  sender: Address;
  txKind: "0x53" | "direct";
  target: Address;
  callLabel: string;
  outcome: StepOutcome;
  policyPreview: BreezePaymentPreview | ChallengePaymentPreview | null;
  beforeBlock: bigint;
  afterBlock: bigint | null;
  beforeQuotaWei: bigint;
  afterQuotaWei: bigint | null;
  quotaDeltaWei: bigint | null;
  txHash: Hash | null;
  rejectionError: string | null;
  attribution: TransactionAttributionReport | null;
}

function parseCliArgs(): { target: TargetMode; broadcast: boolean } {
  const args = process.argv.slice(2);
  let target: TargetMode = "breeze";
  let broadcast = false;

  for (const arg of args) {
    if (arg === "--broadcast") {
      broadcast = true;
    } else if (arg === "--dry-run") {
      broadcast = false;
    } else if (arg.startsWith("--target=")) {
      const val = arg.slice("--target=".length).trim().toLowerCase();
      if (val !== "breeze" && val !== "challenge") {
        throw new Error(`Invalid --target value "${val}". Expected --target=breeze or --target=challenge.`);
      }
      target = val;
    }
  }

  return { target, broadcast };
}

function isValidPrivateKey(v: string | undefined): v is Hex {
  return Boolean(v && /^0x[0-9a-fA-F]{64}$/.test(v.trim()));
}

function loadPrivateKey(
  envName: string,
  fallbackDummy: Hex,
  broadcast: boolean,
): { key: Hex; isDummy: boolean } {
  const raw = process.env[envName]?.trim();
  if (isValidPrivateKey(raw)) {
    return { key: raw as Hex, isDummy: false };
  }
  if (broadcast) {
    throw new Error(
      `Missing valid 32-byte hex ${envName} in environment. Refusing to --broadcast with dummy keys.`,
    );
  }
  return { key: fallbackDummy, isDummy: true };
}

/** Hard Guardrail #1: Refuse to run quota boundary verification against TargetedSponsor. */
function assertNotTargetedSponsor(sponsorAddress: Address): void {
  if (sponsorAddress.toLowerCase() === TARGETED_SPONSOR_ADDRESS.toLowerCase()) {
    throw new Error(
      `GUARDRAIL BLOCKED: Refusing to run quota boundary tests against TargetedSponsor (${TARGETED_SPONSOR_ADDRESS}), which has no per-wallet quota accounting. Use --target=breeze (${BREEZE_POOL_ADDRESS}) or --target=challenge (${CHALLENGE_SPONSOR_ADDRESS}).`,
    );
  }
}

/** Hard Guardrail #2: Block any negative/spoof/revert probe targeting Account B. */
function assertNotAccountBForNegativeProbe(
  stepId: string,
  isNegativeProbe: boolean,
  sender: Address,
  accountB: Address,
): void {
  if (isNegativeProbe && sender.toLowerCase() === accountB.toLowerCase()) {
    throw new Error(
      `GUARDRAIL BLOCKED: Negative/spoof/revert probe "${stepId}" attempted to use Account B (${accountB}). Account B is strictly reserved for the clean control transaction.`,
    );
  }
}

/** Built-in private-key leak scan: aborts before writing any file if any secret appears in output. */
function assertNoPrivateKeyLeak(content: string, secretKeys: Hex[], label: string): void {
  const lower = content.toLowerCase();
  for (const key of secretKeys) {
    const withPrefix = key.toLowerCase();
    const withoutPrefix = withPrefix.slice(2);
    if (lower.includes(withPrefix) || lower.includes(withoutPrefix)) {
      throw new Error(
        `SECRET LEAK GUARDRAIL TRIGGERED: Refusing to output ${label} because a configured private key material was detected.`,
      );
    }
  }
}

async function readRemainingQuota(
  publicClient: PublicClient,
  target: TargetMode,
  sponsor: Address,
  account: Address,
  tenantId: Hex,
): Promise<bigint> {
  if (target === "breeze") {
    return publicClient.readContract({
      address: sponsor,
      abi: BREEZE_POOL_ABI,
      functionName: "remainingSenderBudgetWei",
      args: [tenantId, account],
    });
  }
  return publicClient.readContract({
    address: sponsor,
    abi: CHALLENGE_SPONSOR_ABI,
    functionName: "remainingBudgetWei",
    args: [account],
  });
}

async function previewPolicy(
  publicClient: PublicClient,
  target: TargetMode,
  sponsor: Address,
  ctx: SponsorPaymentContext,
): Promise<BreezePaymentPreview | ChallengePaymentPreview> {
  if (target === "breeze") {
    return checkBreezePayment(publicClient, sponsor, ctx);
  }
  return checkChallengePayment(publicClient, sponsor, ctx);
}

async function pollReceiptWithTimeout(
  publicClient: PublicClient,
  txHash: Hash,
  timeoutMs = 60_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = await publicClient.request({
      method: "eth_getTransactionReceipt",
      params: [txHash],
    });
    if (receipt) return true;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return false;
}

function serializeBigIntJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_k, v) => (typeof v === "bigint" ? v.toString() : v),
    2,
  );
}

function buildSubmissionMarkdown(params: {
  target: TargetMode;
  broadcast: boolean;
  rpcUrl: string;
  sponsorAddress: Address;
  registryAddress: Address;
  referenceAppAddress: Address;
  tenantId: Hex;
  initialBlock: bigint;
  poolLockedWei: bigint;
  poolMaxGasPriceWei: bigint;
  poolPaused: boolean;
  snapshots: AccountSnapshot[];
  steps: BoundaryStepEvidence[];
}): string {
  const baseExplorer = PHAROS_ATLANTIC_EXPLORER_URL.replace(/\/+$/, "");
  const includedReports = params.steps
    .map((s) => s.attribution)
    .filter((r): r is TransactionAttributionReport => r !== null);

  const lines: string[] = [
    `# Project Breeze — Boundary Verification Proof (\`--target=${params.target}\`)`,
    "",
    `- **Generated At:** \`${new Date().toISOString()}\``,
    `- **Mode:** \`${params.broadcast ? "LIVE BROADCAST" : "DRY-RUN PREVIEW"}\``,
    `- **Network:** Pharos Atlantic Testnet (\`v0.19.0\`, Chain ID \`${PHAROS_ATLANTIC_CHAIN_ID}\`, token \`PROS\`)`,
    `- **Sponsor Target:** \`${params.sponsorAddress}\` ([PharosScan](${baseExplorer}/address/${params.sponsorAddress}))`,
    `- **SponsorRegistry:** \`${params.registryAddress}\``,
    `- **ReferenceApp:** \`${params.referenceAppAddress}\``,
    ...(params.target === "breeze" ? [`- **Breeze Tenant ID:** \`${params.tenantId}\``] : []),
    "",
    "## 1. Initial Pool & Account Snapshots",
    "",
    `- **Snapshot Block:** \`${params.initialBlock}\``,
    `- **Registry Locked Balance:** \`${formatEther(params.poolLockedWei)} PROS\``,
    `- **Registry Max Gas Price:** \`${formatGwei(params.poolMaxGasPriceWei)} gwei\``,
    `- **Sponsor Paused:** \`${params.poolPaused}\``,
    "",
    "| Account | Address | Initial Balance (PROS) | Nonce | Initial Remaining Quota (PROS) |",
    "| --- | --- | --- | --- | --- |",
    ...params.snapshots.map(
      (s) =>
        `| Account ${s.label} | \`${s.address}\` | \`${formatEther(s.balanceWei)}\` | \`${s.nonce}\` | \`${formatEther(s.remainingQuotaWei)}\` |`,
    ),
    "",
    "## 2. Boundary Step Results & Policy Previews",
    "",
    "| Step | Sender | Kind | Call | Policy Preview (`checkPayment`) | Outcome | Before/After Block | Quota Δ (PROS) | Tx Link / Rejection |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const s of params.steps) {
    const preview = s.policyPreview
      ? `\`${s.policyPreview.decisionName}\` (code ${s.policyPreview.decisionCode})`
      : "— (direct)";
    const blocks =
      s.afterBlock !== null ? `\`${s.beforeBlock} -> ${s.afterBlock}\`` : `\`${s.beforeBlock}\``;
    const quotaDelta =
      s.quotaDeltaWei !== null ? `\`${formatEther(s.quotaDeltaWei)}\`` : "—";
    const txCell = s.txHash
      ? `[\`${s.txHash.slice(0, 10)}…${s.txHash.slice(-6)}\`](${baseExplorer}/tx/${s.txHash})`
      : s.rejectionError
        ? `Rejected: \`${s.rejectionError.slice(0, 80)}\``
        : "*(dry-run)*";

    lines.push(
      `| **${s.stepId}** (${s.title}) | Account ${s.senderLabel} | \`${s.txKind}\` | \`${s.callLabel}\` | ${preview} | \`${s.outcome}\` | ${blocks} | ${quotaDelta} | ${txCell} |`,
    );
  }

  lines.push("", "## 3. On-Chain Fee & Quota Attribution Table (Audit L4 Verified)", "");
  if (includedReports.length > 0) {
    lines.push(formatAttributionMarkdown(includedReports, baseExplorer));
  } else {
    lines.push("_No transactions broadcast in `--dry-run` mode._");
  }

  lines.push(
    "",
    "## 4. Protocol Semantics Notes",
    "",
    "- **Sponsor Decline vs. Approved App Revert:** A Sponsor Decline (`status: 0x0`, no attributed reservation log, `Quota Δ = 0`) causes the sender to pay gas (or is rejected pre-inclusion). An Approved App Revert (`status: 0x0`, `TenantQuotaReserved` / `QuotaReserved` emitted in a `0x53` tx, `Quota Δ < 0`, `Sender Δ = 0`) deducts the sponsor's upfront gas reservation and settles gas from the sponsor vault.",
    "- **Audit L4 Guard:** Direct non-`0x53` calls to `willPay` are explicitly excluded from sponsored-tx attribution (`quotaLogAttributed = false`, `nonSponsoredDirectWillPayCall = true`).",
    "- **Account B Isolation:** All negative, spoof, and revert probes are blocked from targeting Account B so Account B's clean control transaction remains unaffected.",
    "",
  );

  return lines.join("\n");
}

async function main(): Promise<void> {
  const { target, broadcast } = parseCliArgs();
  const rpcUrl = process.env.PHAROS_RPC_URL?.trim() || PHAROS_ATLANTIC_RPC_URL;
  const registryAddress = (process.env.SPONSOR_REGISTRY_ADDRESS?.trim() ||
    SPONSOR_REGISTRY_ADDRESS) as Address;
  const referenceAppAddress = (process.env.REFERENCE_APP_ADDRESS?.trim() ||
    REFERENCE_APP_ADDRESS) as Address;
  const sponsorAddress =
    target === "breeze"
      ? ((process.env.BREEZE_POOL_ADDRESS?.trim() || BREEZE_POOL_ADDRESS) as Address)
      : ((process.env.CHALLENGE_SPONSOR_ADDRESS?.trim() || CHALLENGE_SPONSOR_ADDRESS) as Address);
  const tenantId = (process.env.BREEZE_TENANT_ID?.trim() ||
    keccak256(toHex("breeze-demo-tenant"))) as Hex;

  // Hard Guardrail #1: Never run quota boundaries against TargetedSponsor
  assertNotTargetedSponsor(sponsorAddress);

  const keyA = loadPrivateKey("ACCOUNT_A_PRIVATE_KEY", DRY_RUN_DUMMY_KEYS.A, broadcast);
  const keyB = loadPrivateKey("ACCOUNT_B_PRIVATE_KEY", DRY_RUN_DUMMY_KEYS.B, broadcast);
  const keyC = loadPrivateKey("ACCOUNT_C_PRIVATE_KEY", DRY_RUN_DUMMY_KEYS.C, broadcast);
  const keySigner = loadPrivateKey(
    "BREEZE_VOUCHER_SIGNER_PRIVATE_KEY",
    DRY_RUN_DUMMY_KEYS.SIGNER,
    false,
  );

  const allRealSecrets = [keyA, keyB, keyC, keySigner]
    .filter((k) => !k.isDummy)
    .map((k) => k.key);

  const accA = privateKeyToAccount(keyA.key);
  const accB = privateKeyToAccount(keyB.key);
  const accC = privateKeyToAccount(keyC.key);

  const publicClient = createPublicClient({
    chain: pharosAtlanticTestnet,
    transport: http(rpcUrl),
  });

  console.log(`\n=== Project Breeze Boundary Verification ===`);
  console.log(`Target:    ${target} (${sponsorAddress})`);
  console.log(`Mode:      ${broadcast ? "LIVE BROADCAST" : "DRY-RUN (0 broadcasts)"}`);
  console.log(`RPC:       ${rpcUrl}`);
  if (target === "breeze") {
    console.log(`Tenant ID: ${tenantId}`);
  }

  // Step 0 — Initial Pool & Account Snapshots
  const [initialBlock, poolReport, sponsorPaused] = await Promise.all([
    publicClient.getBlockNumber(),
    inspectSponsorPool(publicClient, sponsorAddress, registryAddress),
    target === "breeze"
      ? publicClient.readContract({
          address: sponsorAddress,
          abi: BREEZE_POOL_ABI,
          functionName: "paused",
        })
      : publicClient.readContract({
          address: sponsorAddress,
          abi: CHALLENGE_SPONSOR_ABI,
          functionName: "paused",
        }),
  ]);

  const accountsMeta: Array<{ label: "A" | "B" | "C"; account: ReturnType<typeof privateKeyToAccount>; key: Hex }> = [
    { label: "A", account: accA, key: keyA.key },
    { label: "B", account: accB, key: keyB.key },
    { label: "C", account: accC, key: keyC.key },
  ];

  const snapshots: AccountSnapshot[] = [];
  for (const item of accountsMeta) {
    const [balanceWei, nonce, remainingQuotaWei] = await Promise.all([
      publicClient.getBalance({ address: item.account.address }),
      publicClient.getTransactionCount({ address: item.account.address }),
      readRemainingQuota(publicClient, target, sponsorAddress, item.account.address, tenantId),
    ]);
    snapshots.push({
      label: item.label,
      address: item.account.address,
      balanceWei,
      nonce,
      remainingQuotaWei,
    });
  }

  console.log(`\n[Step 0] Snapshot @ block ${initialBlock}`);
  console.log(
    `  Sponsor locked=${formatEther(poolReport.lockedBalanceWei)} PROS | maxGasPrice=${formatGwei(poolReport.maxGasPriceWei)} gwei | paused=${sponsorPaused} | ERC-165 allPassed=${poolReport.erc165.allPassed} (ISponsor=${poolReport.erc165.supportsISponsor})`,
  );
  for (const s of snapshots) {
    console.log(
      `  Account ${s.label} (${s.address}): balance=${formatEther(s.balanceWei)} PROS, nonce=${s.nonce}, quota=${formatEther(s.remainingQuotaWei)} PROS`,
    );
  }

  const nonces: Record<"A" | "B" | "C", bigint> = {
    A: BigInt(snapshots[0].nonce),
    B: BigInt(snapshots[1].nonce),
    C: BigInt(snapshots[2].nonce),
  };

  const maxFeePerGas =
    poolReport.maxGasPriceWei > 0n && poolReport.maxGasPriceWei < 10_000_000_000n
      ? poolReport.maxGasPriceWei
      : 10_000_000_000n;
  const maxPriorityFeePerGas = 0n;
  const gasLimit = 120_000n;
  const defaultPayerData: Hex = target === "breeze" ? encodeMode0PayerData(tenantId) : "0x";

  const runDataOk = encodeFunctionData({
    abi: REFERENCE_APP_ABI,
    functionName: "run",
    args: [1n],
  });
  const runDataRevert = encodeFunctionData({
    abi: REFERENCE_APP_ABI,
    functionName: "run",
    args: [0n],
  });
  const pingData = encodeFunctionData({
    abi: REFERENCE_APP_ABI,
    functionName: "ping",
  });

  const steps: BoundaryStepEvidence[] = [];

  async function execute0x53Step(cfg: {
    stepId: string;
    title: string;
    isNegativeProbe: boolean;
    senderLabel: "A" | "B" | "C";
    senderAccount: ReturnType<typeof privateKeyToAccount>;
    senderKey: Hex;
    to: Address;
    value: bigint;
    data: Hex;
    payerData: Hex;
    callLabel: string;
  }): Promise<void> {
    // Hard Guardrail #2: Never run negative/spoof/revert probes against Account B
    assertNotAccountBForNegativeProbe(
      cfg.stepId,
      cfg.isNegativeProbe,
      cfg.senderAccount.address,
      accB.address,
    );

    const [beforeBlock, beforeQuotaWei] = await Promise.all([
      publicClient.getBlockNumber(),
      readRemainingQuota(publicClient, target, sponsorAddress, cfg.senderAccount.address, tenantId),
    ]);

    const nonce = nonces[cfg.senderLabel];
    const ctx: SponsorPaymentContext = {
      chainId: BigInt(PHAROS_ATLANTIC_CHAIN_ID),
      sender: cfg.senderAccount.address,
      nonce,
      gasLimit,
      maxFeePerGas,
      effectivePriorityFeePerGas: maxPriorityFeePerGas,
      calls: [{ to: cfg.to, value: cfg.value, data: cfg.data }],
      payerData: cfg.payerData,
    };

    const policyPreview = await previewPolicy(publicClient, target, sponsorAddress, ctx);

    // Always encode & sign 0x53 locally even in --dry-run to validate RLP + signature pipeline
    const signed = await signAndEncodeSponsoredTx(cfg.senderKey, {
      chainId: BigInt(PHAROS_ATLANTIC_CHAIN_ID),
      nonce,
      maxPriorityFeePerGas,
      maxFeePerGas,
      gasLimit,
      to: cfg.to,
      value: cfg.value,
      data: cfg.data,
      payer: sponsorAddress,
      payerData: cfg.payerData,
    });

    if (!broadcast) {
      console.log(
        `  [${cfg.stepId}] DRY-RUN | Account ${cfg.senderLabel} | ${cfg.callLabel} | preview=${policyPreview.decisionName} (code ${policyPreview.decisionCode}) | rawTx=${signed.rawTx.slice(0, 18)}…`,
      );
      steps.push({
        stepId: cfg.stepId,
        title: cfg.title,
        isNegativeProbe: cfg.isNegativeProbe,
        senderLabel: cfg.senderLabel,
        sender: cfg.senderAccount.address,
        txKind: "0x53",
        target: cfg.to,
        callLabel: cfg.callLabel,
        outcome: "DRY_RUN_ONLY",
        policyPreview,
        beforeBlock,
        afterBlock: null,
        beforeQuotaWei,
        afterQuotaWei: null,
        quotaDeltaWei: null,
        txHash: null,
        rejectionError: null,
        attribution: null,
      });
      return;
    }

    try {
      const txHash = (await publicClient.request({
        method: "eth_sendRawTransaction",
        params: [signed.rawTx],
      })) as Hash;

      const mined = await pollReceiptWithTimeout(publicClient, txHash);
      if (!mined) {
        steps.push({
          stepId: cfg.stepId,
          title: cfg.title,
          isNegativeProbe: cfg.isNegativeProbe,
          senderLabel: cfg.senderLabel,
          sender: cfg.senderAccount.address,
          txKind: "0x53",
          target: cfg.to,
          callLabel: cfg.callLabel,
          outcome: "INCONCLUSIVE_TIMEOUT",
          policyPreview,
          beforeBlock,
          afterBlock: await publicClient.getBlockNumber(),
          beforeQuotaWei,
          afterQuotaWei: null,
          quotaDeltaWei: null,
          txHash,
          rejectionError: "Receipt polling timed out after 60s",
          attribution: null,
        });
        return;
      }

      nonces[cfg.senderLabel] += 1n;
      const attribution = await attributeTransaction(publicClient, txHash, {
        registryAddress,
        expectedSponsor: sponsorAddress,
        sponsorKind: target,
        breezeTenantId: tenantId,
      });
      const afterQuotaWei = await readRemainingQuota(
        publicClient,
        target,
        sponsorAddress,
        cfg.senderAccount.address,
        tenantId,
      );

      console.log(
        `  [${cfg.stepId}] INCLUDED | ${txHash} | ${attribution.classification} | Quota Δ=${formatEther(afterQuotaWei - beforeQuotaWei)} PROS`,
      );
      steps.push({
        stepId: cfg.stepId,
        title: cfg.title,
        isNegativeProbe: cfg.isNegativeProbe,
        senderLabel: cfg.senderLabel,
        sender: cfg.senderAccount.address,
        txKind: "0x53",
        target: cfg.to,
        callLabel: cfg.callLabel,
        outcome: "INCLUDED",
        policyPreview,
        beforeBlock,
        afterBlock: attribution.blockNumber,
        beforeQuotaWei,
        afterQuotaWei,
        quotaDeltaWei: afterQuotaWei - beforeQuotaWei,
        txHash,
        rejectionError: null,
        attribution,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const afterBlock = await publicClient.getBlockNumber();
      const afterQuotaWei = await readRemainingQuota(
        publicClient,
        target,
        sponsorAddress,
        cfg.senderAccount.address,
        tenantId,
      );
      console.log(`  [${cfg.stepId}] REJECTED_BEFORE_INCLUSION | ${msg.slice(0, 120)}`);
      steps.push({
        stepId: cfg.stepId,
        title: cfg.title,
        isNegativeProbe: cfg.isNegativeProbe,
        senderLabel: cfg.senderLabel,
        sender: cfg.senderAccount.address,
        txKind: "0x53",
        target: cfg.to,
        callLabel: cfg.callLabel,
        outcome: "REJECTED_BEFORE_INCLUSION",
        policyPreview,
        beforeBlock,
        afterBlock,
        beforeQuotaWei,
        afterQuotaWei,
        quotaDeltaWei: afterQuotaWei - beforeQuotaWei,
        txHash: null,
        rejectionError: msg,
        attribution: null,
      });
    }
  }

  console.log(`\n[Step 1] Boundary Case A — Identity & Call Isolation`);
  await execute0x53Step({
    stepId: "A1",
    title: "Account C Unauthorized / Zero-Budget Probe",
    isNegativeProbe: true,
    senderLabel: "C",
    senderAccount: accC,
    senderKey: keyC.key,
    to: referenceAppAddress,
    value: 0n,
    data: runDataOk,
    payerData: defaultPayerData,
    callLabel: "ReferenceApp.run(1)",
  });

  await execute0x53Step({
    stepId: "A2",
    title: "Account A Disallowed Selector (ping)",
    isNegativeProbe: true,
    senderLabel: "A",
    senderAccount: accA,
    senderKey: keyA.key,
    to: referenceAppAddress,
    value: 0n,
    data: pingData,
    payerData: defaultPayerData,
    callLabel: "ReferenceApp.ping()",
  });

  if (target === "breeze") {
    const spoofedVoucher = await signMode1VoucherPayerData({
      signerPrivateKey: keySigner.key,
      chainId: BigInt(PHAROS_ATLANTIC_CHAIN_ID),
      verifyingContract: sponsorAddress,
      tenantId,
      sender: accA.address, // Signed for A, replayed by C
      target: referenceAppAddress,
      selector: "0xa444f5e9",
      maxGasLimit: gasLimit,
      maxFeePerGas,
      epoch: 1n,
      salt: keccak256(toHex("boundary-a3-spoof")),
    });

    await execute0x53Step({
      stepId: "A3",
      title: "Account C Spoofing Account A Mode 0x01 Voucher",
      isNegativeProbe: true,
      senderLabel: "C",
      senderAccount: accC,
      senderKey: keyC.key,
      to: referenceAppAddress,
      value: 0n,
      data: runDataOk,
      payerData: spoofedVoucher.payerData,
      callLabel: "ReferenceApp.run(1) [Mode 0x01 spoof]",
    });
  }

  console.log(`\n[Step 2] Boundary Case B — Fee Attribution & Quota Accounting`);
  await execute0x53Step({
    stepId: "B1",
    title: "Account A Sponsored Success",
    isNegativeProbe: false,
    senderLabel: "A",
    senderAccount: accA,
    senderKey: keyA.key,
    to: referenceAppAddress,
    value: 0n,
    data: runDataOk,
    payerData: defaultPayerData,
    callLabel: "ReferenceApp.run(1)",
  });

  await execute0x53Step({
    stepId: "B2",
    title: "Account A Approved App Revert (ZeroInput)",
    isNegativeProbe: true,
    senderLabel: "A",
    senderAccount: accA,
    senderKey: keyA.key,
    to: referenceAppAddress,
    value: 0n,
    data: runDataRevert,
    payerData: defaultPayerData,
    callLabel: "ReferenceApp.run(0) [ZeroInput revert]",
  });

  // B3: Direct self-paid non-0x53 transaction from Account A
  {
    const [beforeBlock, beforeQuotaWei] = await Promise.all([
      publicClient.getBlockNumber(),
      readRemainingQuota(publicClient, target, sponsorAddress, accA.address, tenantId),
    ]);

    if (!broadcast) {
      console.log(
        `  [B3] DRY-RUN | Account A | Direct non-0x53 ReferenceApp.ping() | self-paid control`,
      );
      steps.push({
        stepId: "B3",
        title: "Account A Direct Non-0x53 Self-Paid Call",
        isNegativeProbe: false,
        senderLabel: "A",
        sender: accA.address,
        txKind: "direct",
        target: referenceAppAddress,
        callLabel: "ReferenceApp.ping() [direct EIP-1559]",
        outcome: "DRY_RUN_ONLY",
        policyPreview: null,
        beforeBlock,
        afterBlock: null,
        beforeQuotaWei,
        afterQuotaWei: null,
        quotaDeltaWei: null,
        txHash: null,
        rejectionError: null,
        attribution: null,
      });
    } else {
      const walletA = createWalletClient({
        account: accA,
        chain: pharosAtlanticTestnet,
        transport: http(rpcUrl),
      });
      try {
        const txHash = await walletA.sendTransaction({
          to: referenceAppAddress,
          data: pingData,
          gas: 60_000n,
          maxFeePerGas,
          maxPriorityFeePerGas,
          nonce: Number(nonces.A),
        });
        const mined = await pollReceiptWithTimeout(publicClient, txHash);
        if (mined) {
          nonces.A += 1n;
          const attribution = await attributeTransaction(publicClient, txHash, {
            registryAddress,
            expectedSponsor: sponsorAddress,
            sponsorKind: target,
            breezeTenantId: tenantId,
          });
          const afterQuotaWei = await readRemainingQuota(
            publicClient,
            target,
            sponsorAddress,
            accA.address,
            tenantId,
          );
          console.log(
            `  [B3] INCLUDED | ${txHash} | ${attribution.classification} | Sender Δ=${attribution.senderBalanceDeltaWei !== null ? formatEther(attribution.senderBalanceDeltaWei) : "N/A"} PROS`,
          );
          steps.push({
            stepId: "B3",
            title: "Account A Direct Non-0x53 Self-Paid Call",
            isNegativeProbe: false,
            senderLabel: "A",
            sender: accA.address,
            txKind: "direct",
            target: referenceAppAddress,
            callLabel: "ReferenceApp.ping() [direct EIP-1559]",
            outcome: "INCLUDED",
            policyPreview: null,
            beforeBlock,
            afterBlock: attribution.blockNumber,
            beforeQuotaWei,
            afterQuotaWei,
            quotaDeltaWei: afterQuotaWei - beforeQuotaWei,
            txHash,
            rejectionError: null,
            attribution,
          });
        } else {
          steps.push({
            stepId: "B3",
            title: "Account A Direct Non-0x53 Self-Paid Call",
            isNegativeProbe: false,
            senderLabel: "A",
            sender: accA.address,
            txKind: "direct",
            target: referenceAppAddress,
            callLabel: "ReferenceApp.ping() [direct EIP-1559]",
            outcome: "INCONCLUSIVE_TIMEOUT",
            policyPreview: null,
            beforeBlock,
            afterBlock: await publicClient.getBlockNumber(),
            beforeQuotaWei,
            afterQuotaWei: null,
            quotaDeltaWei: null,
            txHash,
            rejectionError: "Receipt polling timed out after 60s",
            attribution: null,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        steps.push({
          stepId: "B3",
          title: "Account A Direct Non-0x53 Self-Paid Call",
          isNegativeProbe: false,
          senderLabel: "A",
          sender: accA.address,
          txKind: "direct",
          target: referenceAppAddress,
          callLabel: "ReferenceApp.ping() [direct EIP-1559]",
          outcome: "REJECTED_BEFORE_INCLUSION",
          policyPreview: null,
          beforeBlock,
          afterBlock: await publicClient.getBlockNumber(),
          beforeQuotaWei,
          afterQuotaWei: beforeQuotaWei,
          quotaDeltaWei: 0n,
          txHash: null,
          rejectionError: msg,
          attribution: null,
        });
      }
    }
  }

  console.log(`\n[Step 3] Account B Clean Control Transaction`);
  await execute0x53Step({
    stepId: "CTRL_B",
    title: "Account B Clean Control Sponsored Tx",
    isNegativeProbe: false,
    senderLabel: "B",
    senderAccount: accB,
    senderKey: keyB.key,
    to: referenceAppAddress,
    value: 0n,
    data: runDataOk,
    payerData: defaultPayerData,
    callLabel: "ReferenceApp.run(1)",
  });

  const markdown = buildSubmissionMarkdown({
    target,
    broadcast,
    rpcUrl,
    sponsorAddress,
    registryAddress,
    referenceAppAddress,
    tenantId,
    initialBlock,
    poolLockedWei: poolReport.lockedBalanceWei,
    poolMaxGasPriceWei: poolReport.maxGasPriceWei,
    poolPaused: sponsorPaused,
    snapshots,
    steps,
  });

  const evidenceJson = serializeBigIntJson({
    generatedAt: new Date().toISOString(),
    target,
    broadcast,
    chainId: PHAROS_ATLANTIC_CHAIN_ID,
    sponsorAddress,
    registryAddress,
    referenceAppAddress,
    tenantId: target === "breeze" ? tenantId : undefined,
    initialBlock,
    pool: {
      lockedBalanceWei: poolReport.lockedBalanceWei,
      maxGasPriceWei: poolReport.maxGasPriceWei,
      paused: sponsorPaused,
      erc165: poolReport.erc165,
    },
    snapshots,
    steps,
  });

  // Built-in private-key leak scan BEFORE any output or file write
  assertNoPrivateKeyLeak(markdown, allRealSecrets, "SUBMISSION_PROOF.md");
  assertNoPrivateKeyLeak(evidenceJson, allRealSecrets, "evidence JSON");

  if (broadcast) {
    const proofPath = path.join(REPO_ROOT, "SUBMISSION_PROOF.md");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const jsonPath = path.join(__dirname, `evidence-${target}-${stamp}.json`);
    fs.writeFileSync(proofPath, markdown, "utf8");
    fs.writeFileSync(jsonPath, evidenceJson, "utf8");
    console.log(`\nWrote ${proofPath} and ${jsonPath} (secret leak scan passed).`);
  } else {
    console.log(
      `\n[DRY-RUN COMPLETE] 0 live transactions broadcast. Secret leak scan passed. Run with --target=${target} --broadcast to execute live and write SUBMISSION_PROOF.md.`,
    );
  }
}

main().catch((err) => {
  console.error("Boundary verification failed:", err);
  process.exit(1);
});
