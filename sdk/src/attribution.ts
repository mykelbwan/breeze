import {
  decodeEventLog,
  formatEther,
  formatGwei,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
} from "viem";
import {
  BREEZE_POOL_ABI,
  CHALLENGE_SPONSOR_ABI,
  PHAROS_ATLANTIC_EXPLORER_URL,
  SPONSOR_REGISTRY_ABI,
  SPONSOR_REGISTRY_ADDRESS,
} from "./constants.js";

export type AttributionClassification =
  | "SPONSOR_PAID_SUCCESS"
  | "SPONSOR_PAID_APP_REVERT"
  | "SENDER_PAID_REJECTED_OR_DIRECT";

export interface RawPharosTransaction {
  hash: Hash;
  type: Hex | number;
  blockNumber: Hex | null;
  from: Address;
  to: Address | null;
  nonce: Hex;
  gas: Hex;
  gasPrice?: Hex;
  maxFeePerGas?: Hex;
  maxPriorityFeePerGas?: Hex;
  value: Hex;
  input: Hex;
  payer?: Address;
  payerData?: Hex;
}

export interface RawPharosLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  logIndex: Hex;
}

export interface RawPharosReceipt {
  transactionHash: Hash;
  type: Hex | number;
  status: Hex;
  blockNumber: Hex;
  transactionIndex?: Hex;
  from: Address;
  to: Address | null;
  payer?: Address;
  gasUsed: Hex;
  cumulativeGasUsed: Hex;
  effectiveGasPrice: Hex;
  logs: RawPharosLog[];
}

export interface DecodedQuotaReservedLog {
  kind: "TenantQuotaReserved" | "QuotaReserved";
  emitter: Address;
  sender: Address;
  nonce: bigint;
  reservedWei: bigint;
  remainingWei: bigint;
  tenantId?: Hex;
  mode?: number;
}

export interface SponsoredQuotaLogCheck {
  isSponsored0x53: boolean;
  /** Decoded reservation log present anywhere in receipt.logs, regardless of tx type. */
  rawQuotaLog: DecodedQuotaReservedLog | null;
  /** Non-null ONLY when Audit L4 passes: type is 0x53 (83) AND payer matches log emitter (and expectedSponsor if given). */
  attributedQuotaLog: DecodedQuotaReservedLog | null;
  /** True when a reservation log was emitted in a non-0x53 tx or payer mismatch (e.g. direct call to willPay). */
  nonSponsoredDirectWillPayCall: boolean;
  reason: string | null;
}

export interface AttributeTransactionOptions {
  registryAddress?: Address;
  /** Expected sponsor address for Audit L4 attribution verification and quota snapshotting. */
  expectedSponsor?: Address;
  /** Optional sponsor kind hint for before/after quota snapshotting when no reservation log was emitted (e.g. declines). */
  sponsorKind?: "breeze" | "challenge";
  /** For BreezePool quota snapshotting on declines (when TenantQuotaReserved is absent). */
  breezeTenantId?: Hex;
  breezeMode?: 0 | 1;
}

export interface TransactionAttributionReport {
  txHash: Hash;
  txType: Hex;
  isSponsored0x53: boolean;
  classification: AttributionClassification;
  status: "success" | "reverted";
  blockNumber: bigint;
  transactionIndex: number | null;
  sender: Address;
  to: Address | null;
  payer: Address | null;
  valueWei: bigint;
  gasLimit: bigint;
  gasUsed: bigint;
  effectiveGasPriceWei: bigint;
  totalFeeWei: bigint;
  sponsorLogEmitted: boolean;
  sponsorLogAddress: Address | null;
  quotaLogAttributed: boolean;
  nonSponsoredDirectWillPayCall: boolean;
  decodedQuotaLog: DecodedQuotaReservedLog | null;
  quotaBeforeWei: bigint | null;
  quotaAfterWei: bigint | null;
  quotaDeltaWei: bigint | null;
  senderBalanceBeforeWei: bigint | null;
  senderBalanceAfterWei: bigint | null;
  senderBalanceDeltaWei: bigint | null;
  sponsorLockedBeforeWei: bigint | null;
  sponsorLockedAfterWei: bigint | null;
  sponsorPoolDeltaWei: bigint | null;
  notes: string[];
}

export function isTxType0x53(txType: Hex | number | undefined | null): boolean {
  if (typeof txType === "number") return txType === 0x53;
  if (typeof txType === "string") {
    const norm = txType.toLowerCase();
    return norm === "0x53" || norm === "83";
  }
  return false;
}

function normalizeTxTypeHex(txType: Hex | number | undefined | null): Hex {
  if (typeof txType === "number") return `0x${txType.toString(16)}` as Hex;
  if (typeof txType === "string" && txType.startsWith("0x")) return txType as Hex;
  return "0x0";
}

function tryDecodeQuotaLog(log: RawPharosLog): DecodedQuotaReservedLog | null {
  if (!log.topics || log.topics.length === 0) return null;

  // Try BreezePool.TenantQuotaReserved
  try {
    const decoded = decodeEventLog({
      abi: BREEZE_POOL_ABI,
      eventName: "TenantQuotaReserved",
      data: log.data,
      topics: log.topics as [Hex, ...Hex[]],
    });
    const args = decoded.args;
    return {
      kind: "TenantQuotaReserved",
      emitter: log.address,
      tenantId: args.tenantId,
      sender: args.sender,
      nonce: args.nonce,
      mode: Number(args.mode),
      reservedWei: args.reservedWei,
      remainingWei: args.remainingWei,
    };
  } catch {
    // Not TenantQuotaReserved
  }

  // Try ChallengeSponsor.QuotaReserved
  try {
    const decoded = decodeEventLog({
      abi: CHALLENGE_SPONSOR_ABI,
      eventName: "QuotaReserved",
      data: log.data,
      topics: log.topics as [Hex, ...Hex[]],
    });
    const args = decoded.args;
    return {
      kind: "QuotaReserved",
      emitter: log.address,
      sender: args.sender,
      nonce: args.nonce,
      reservedWei: args.reservedWei,
      remainingWei: args.remainingWei,
    };
  } catch {
    // Not QuotaReserved
  }

  return null;
}

/**
 * Audit L4 Guard:
 * Only attributes `TenantQuotaReserved` / `QuotaReserved` logs as sponsored-tx execution
 * when `receipt.type` is `0x53` (83) AND `receipt.payer` matches the log emitter
 * (and `expectedSponsor` if specified). Direct non-0x53 calls to `willPay` are flagged
 * as `nonSponsoredDirectWillPayCall: true` and never misattributed as sponsored.
 */
export function extractSponsoredQuotaLog(
  receipt: Pick<RawPharosReceipt, "type" | "payer" | "logs">,
  expectedSponsor?: Address,
): SponsoredQuotaLogCheck {
  const sponsored0x53 = isTxType0x53(receipt.type);
  let rawQuotaLog: DecodedQuotaReservedLog | null = null;

  for (const log of receipt.logs ?? []) {
    const decoded = tryDecodeQuotaLog(log);
    if (decoded) {
      rawQuotaLog = decoded;
      break;
    }
  }

  if (!rawQuotaLog) {
    return {
      isSponsored0x53: sponsored0x53,
      rawQuotaLog: null,
      attributedQuotaLog: null,
      nonSponsoredDirectWillPayCall: false,
      reason: null,
    };
  }

  if (!sponsored0x53) {
    return {
      isSponsored0x53: false,
      rawQuotaLog,
      attributedQuotaLog: null,
      nonSponsoredDirectWillPayCall: true,
      reason: `Audit L4: ${rawQuotaLog.kind} emitted in non-0x53 tx (type=${String(receipt.type)}); direct call to willPay is NOT a sponsored transaction.`,
    };
  }

  const payer = receipt.payer?.toLowerCase();
  const emitter = rawQuotaLog.emitter.toLowerCase();
  if (!payer || payer !== emitter) {
    return {
      isSponsored0x53: true,
      rawQuotaLog,
      attributedQuotaLog: null,
      nonSponsoredDirectWillPayCall: true,
      reason: `Audit L4: ${rawQuotaLog.kind} emitter (${rawQuotaLog.emitter}) does not match 0x53 payer (${receipt.payer ?? "none"}).`,
    };
  }

  if (expectedSponsor && payer !== expectedSponsor.toLowerCase()) {
    return {
      isSponsored0x53: true,
      rawQuotaLog,
      attributedQuotaLog: null,
      nonSponsoredDirectWillPayCall: true,
      reason: `Audit L4: 0x53 payer (${receipt.payer}) does not match expected sponsor (${expectedSponsor}).`,
    };
  }

  return {
    isSponsored0x53: true,
    rawQuotaLog,
    attributedQuotaLog: rawQuotaLog,
    nonSponsoredDirectWillPayCall: false,
    reason: null,
  };
}

/**
 * Reconciles fee and quota attribution for a confirmed Pharos transaction by fetching raw
 * `eth_getTransactionByHash` & `eth_getTransactionReceipt` (preserving `0x53` + `payer`),
 * enforcing the Audit L4 non-0x53 guard on `TenantQuotaReserved` / `QuotaReserved` logs,
 * and comparing pre/post sender balances, SponsorRegistry locked balances, and per-sender/bucket quotas
 * across `blockNumber - 1 -> blockNumber`.
 */
export async function attributeTransaction(
  publicClient: PublicClient,
  txHash: Hash,
  optionsOrRegistry: AttributeTransactionOptions | Address = {},
): Promise<TransactionAttributionReport> {
  const options: AttributeTransactionOptions =
    typeof optionsOrRegistry === "string"
      ? { registryAddress: optionsOrRegistry }
      : optionsOrRegistry;
  const registryAddress = options.registryAddress ?? SPONSOR_REGISTRY_ADDRESS;

  const [rawTx, rawReceipt] = await Promise.all([
    publicClient.request({
      method: "eth_getTransactionByHash",
      params: [txHash],
    }) as Promise<RawPharosTransaction | null>,
    publicClient.request({
      method: "eth_getTransactionReceipt",
      params: [txHash],
    }) as Promise<RawPharosReceipt | null>,
  ]);

  if (!rawTx || !rawReceipt) {
    throw new Error(`Transaction or receipt not found on RPC for hash ${txHash}`);
  }

  const txType = normalizeTxTypeHex(rawReceipt.type ?? rawTx.type ?? "0x0");
  const isSponsored0x53 = isTxType0x53(rawReceipt.type ?? rawTx.type);
  const status: "success" | "reverted" = rawReceipt.status === "0x1" ? "success" : "reverted";
  const blockNumber = BigInt(rawReceipt.blockNumber);
  const preBlock = blockNumber > 0n ? blockNumber - 1n : 0n;
  const transactionIndex =
    rawReceipt.transactionIndex !== undefined ? Number(BigInt(rawReceipt.transactionIndex)) : null;

  const sender = rawReceipt.from;
  const to = rawReceipt.to;
  const payer = (rawReceipt.payer ?? rawTx.payer ?? null) as Address | null;
  const valueWei = BigInt(rawTx.value ?? "0x0");
  const gasLimit = BigInt(rawTx.gas ?? "0x0");
  const gasUsed = BigInt(rawReceipt.gasUsed ?? "0x0");
  const effectiveGasPriceWei = BigInt(rawReceipt.effectiveGasPrice ?? rawTx.gasPrice ?? "0x0");
  const totalFeeWei = gasUsed * effectiveGasPriceWei;

  // Audit L4 check on TenantQuotaReserved / QuotaReserved logs
  const quotaCheck = extractSponsoredQuotaLog(
    { type: rawReceipt.type ?? rawTx.type, payer: payer ?? undefined, logs: rawReceipt.logs ?? [] },
    options.expectedSponsor,
  );

  // Check if logs[0] was emitted by the sponsor contract inside 0x53 willPay
  const firstLog = rawReceipt.logs?.[0];
  const sponsorLogEmitted = Boolean(
    isSponsored0x53 && payer && firstLog && firstLog.address.toLowerCase() === payer.toLowerCase(),
  );
  const sponsorLogAddress = sponsorLogEmitted && firstLog ? firstLog.address : null;

  // Query pre/post sender balance (block N - 1 vs block N)
  let senderBalanceBeforeWei: bigint | null = null;
  let senderBalanceAfterWei: bigint | null = null;
  try {
    const [preBal, postBal] = await Promise.all([
      publicClient.getBalance({ address: sender, blockNumber: preBlock }),
      publicClient.getBalance({ address: sender, blockNumber }),
    ]);
    senderBalanceBeforeWei = preBal;
    senderBalanceAfterWei = postBal;
  } catch {
    // Historical state may be pruned on non-archive RPC nodes
  }

  // Query pre/post sponsor lockedBalanceOf in SponsorRegistry (block N - 1 vs block N)
  const effectiveSponsor = payer ?? options.expectedSponsor ?? null;
  let sponsorLockedBeforeWei: bigint | null = null;
  let sponsorLockedAfterWei: bigint | null = null;
  if (effectiveSponsor) {
    try {
      const [preLocked, postLocked] = await Promise.all([
        publicClient.readContract({
          address: registryAddress,
          abi: SPONSOR_REGISTRY_ABI,
          functionName: "lockedBalanceOf",
          args: [effectiveSponsor],
          blockNumber: preBlock,
        }),
        publicClient.readContract({
          address: registryAddress,
          abi: SPONSOR_REGISTRY_ABI,
          functionName: "lockedBalanceOf",
          args: [effectiveSponsor],
          blockNumber,
        }),
      ]);
      sponsorLockedBeforeWei = preLocked;
      sponsorLockedAfterWei = postLocked;
    } catch {
      // Historical state may be pruned
    }
  }

  // Snapshot before/after quota in BreezePool or ChallengeSponsor (block N - 1 vs block N)
  let quotaBeforeWei: bigint | null = null;
  let quotaAfterWei: bigint | null = null;
  const sponsorTarget = effectiveSponsor;
  const inferredKind =
    options.sponsorKind ??
    (quotaCheck.rawQuotaLog?.kind === "TenantQuotaReserved"
      ? "breeze"
      : quotaCheck.rawQuotaLog?.kind === "QuotaReserved"
        ? "challenge"
        : undefined);

  if (sponsorTarget && inferredKind === "breeze") {
    const tenantId = quotaCheck.rawQuotaLog?.tenantId ?? options.breezeTenantId;
    const mode = quotaCheck.rawQuotaLog?.mode ?? options.breezeMode ?? 0;
    if (tenantId) {
      try {
        if (mode === 1) {
          const bucket = await publicClient.readContract({
            address: sponsorTarget,
            abi: BREEZE_POOL_ABI,
            functionName: "bucketOf",
            args: [tenantId, sender],
            blockNumber,
          });
          const [preQ, postQ] = await Promise.all([
            publicClient.readContract({
              address: sponsorTarget,
              abi: BREEZE_POOL_ABI,
              functionName: "remainingBucketBudgetWei",
              args: [tenantId, bucket],
              blockNumber: preBlock,
            }),
            publicClient.readContract({
              address: sponsorTarget,
              abi: BREEZE_POOL_ABI,
              functionName: "remainingBucketBudgetWei",
              args: [tenantId, bucket],
              blockNumber,
            }),
          ]);
          quotaBeforeWei = preQ;
          quotaAfterWei = postQ;
        } else {
          const [preQ, postQ] = await Promise.all([
            publicClient.readContract({
              address: sponsorTarget,
              abi: BREEZE_POOL_ABI,
              functionName: "remainingSenderBudgetWei",
              args: [tenantId, sender],
              blockNumber: preBlock,
            }),
            publicClient.readContract({
              address: sponsorTarget,
              abi: BREEZE_POOL_ABI,
              functionName: "remainingSenderBudgetWei",
              args: [tenantId, sender],
              blockNumber,
            }),
          ]);
          quotaBeforeWei = preQ;
          quotaAfterWei = postQ;
        }
      } catch {
        // Historical state pruned or tenant not found
      }
    }
  } else if (sponsorTarget && inferredKind === "challenge") {
    try {
      const [preQ, postQ] = await Promise.all([
        publicClient.readContract({
          address: sponsorTarget,
          abi: CHALLENGE_SPONSOR_ABI,
          functionName: "remainingBudgetWei",
          args: [sender],
          blockNumber: preBlock,
        }),
        publicClient.readContract({
          address: sponsorTarget,
          abi: CHALLENGE_SPONSOR_ABI,
          functionName: "remainingBudgetWei",
          args: [sender],
          blockNumber,
        }),
      ]);
      quotaBeforeWei = preQ;
      quotaAfterWei = postQ;
    } catch {
      // Historical state pruned
    }
  }

  const senderBalanceDeltaWei =
    senderBalanceBeforeWei !== null && senderBalanceAfterWei !== null
      ? senderBalanceAfterWei - senderBalanceBeforeWei
      : null;

  const sponsorPoolDeltaWei =
    sponsorLockedBeforeWei !== null && sponsorLockedAfterWei !== null
      ? sponsorLockedAfterWei - sponsorLockedBeforeWei
      : null;

  const quotaDeltaWei =
    quotaBeforeWei !== null && quotaAfterWei !== null
      ? quotaAfterWei - quotaBeforeWei
      : null;

  let classification: AttributionClassification;
  const notes: string[] = [];

  if (quotaCheck.reason) {
    notes.push(quotaCheck.reason);
  }

  const senderPaidGas =
    senderBalanceDeltaWei !== null && senderBalanceDeltaWei + valueWei < 0n;
  const sponsorPaidGas =
    isSponsored0x53 &&
    ((sponsorPoolDeltaWei !== null && sponsorPoolDeltaWei < 0n) ||
      (sponsorPoolDeltaWei === null && (quotaCheck.attributedQuotaLog !== null || sponsorLogEmitted)));

  if (!isSponsored0x53 || senderPaidGas) {
    classification = "SENDER_PAID_REJECTED_OR_DIRECT";
    if (isSponsored0x53) {
      notes.push(
        `Sponsor Decline included on-chain (status=${status}, reservationLog=none, Quota Δ=${quotaDeltaWei !== null ? formatEther(quotaDeltaWei) : "0"} PROS): sponsor did not pay; sender ${sender} absorbed the gas fee (${formatEther(totalFeeWei)} PROS).`,
      );
    } else if (quotaCheck.nonSponsoredDirectWillPayCall) {
      notes.push(
        `Direct non-0x53 call to willPay (type ${txType}): sender ${sender} paid gas directly (${formatEther(totalFeeWei)} PROS). Not attributed as sponsored execution.`,
      );
    } else {
      notes.push(
        `Direct non-sponsored transaction (type ${txType}): sender ${sender} paid gas directly (${formatEther(totalFeeWei)} PROS).`,
      );
    }
  } else if (status === "success" && (sponsorPaidGas || senderBalanceDeltaWei === 0n)) {
    classification = "SPONSOR_PAID_SUCCESS";
    notes.push(
      `Native 0x53 sponsored tx succeeded; payer ${payer} funded ${formatEther(totalFeeWei)} PROS (${gasUsed} gas @ ${formatGwei(effectiveGasPriceWei)} gwei).`,
    );
  } else if (status === "reverted" && (sponsorPaidGas || quotaCheck.attributedQuotaLog !== null)) {
    classification = "SPONSOR_PAID_APP_REVERT";
    notes.push(
      `Approved App Revert: 0x53 willPay approved (${quotaCheck.attributedQuotaLog?.kind ?? "sponsor log"} emitted, Quota Δ=${quotaDeltaWei !== null ? formatEther(quotaDeltaWei) : "consumed"} PROS) and target reverted; payer ${payer} settled ${formatEther(totalFeeWei)} PROS while Sender Δ=0 PROS.`,
    );
  } else {
    classification = "SENDER_PAID_REJECTED_OR_DIRECT";
    notes.push(
      `Transaction (type ${txType}, status=${status}) was not funded by sponsor ${payer ?? "(none)"}; sender ${sender} bore execution cost (${formatEther(totalFeeWei)} PROS).`,
    );
  }

  if (quotaCheck.attributedQuotaLog) {
    notes.push(
      `Attributed ${quotaCheck.attributedQuotaLog.kind}: reserved=${formatEther(quotaCheck.attributedQuotaLog.reservedWei)} PROS, remaining=${formatEther(quotaCheck.attributedQuotaLog.remainingWei)} PROS.`,
    );
  } else if (sponsorLogEmitted) {
    notes.push(`logs[0] emitted by sponsor ${sponsorLogAddress} inside 0x53 willPay authorization.`);
  }

  if (senderBalanceDeltaWei !== null) {
    notes.push(
      `Sender balance delta (block ${preBlock} -> ${blockNumber}): ${formatEther(senderBalanceDeltaWei)} PROS.`,
    );
  }
  if (sponsorPoolDeltaWei !== null) {
    notes.push(
      `Sponsor lockedBalanceOf delta (block ${preBlock} -> ${blockNumber}): ${formatEther(sponsorPoolDeltaWei)} PROS.`,
    );
  }
  if (quotaDeltaWei !== null) {
    notes.push(
      `Sponsor quota delta (block ${preBlock} -> ${blockNumber}): ${formatEther(quotaDeltaWei)} PROS.`,
    );
  }

  return {
    txHash,
    txType,
    isSponsored0x53,
    classification,
    status,
    blockNumber,
    transactionIndex,
    sender,
    to,
    payer,
    valueWei,
    gasLimit,
    gasUsed,
    effectiveGasPriceWei,
    totalFeeWei,
    sponsorLogEmitted,
    sponsorLogAddress,
    quotaLogAttributed: quotaCheck.attributedQuotaLog !== null,
    nonSponsoredDirectWillPayCall: quotaCheck.nonSponsoredDirectWillPayCall,
    decodedQuotaLog: quotaCheck.attributedQuotaLog ?? quotaCheck.rawQuotaLog,
    quotaBeforeWei,
    quotaAfterWei,
    quotaDeltaWei,
    senderBalanceBeforeWei,
    senderBalanceAfterWei,
    senderBalanceDeltaWei,
    sponsorLockedBeforeWei,
    sponsorLockedAfterWei,
    sponsorPoolDeltaWei,
    notes,
  };
}

function shortHex(hex: string): string {
  return `${hex.slice(0, 10)}…${hex.slice(-6)}`;
}

/**
 * Formats one or more TransactionAttributionReports into a clean Markdown table
 * ready to paste into SUBMISSION_PROOF.md or README.md.
 */
export function formatAttributionMarkdown(
  reports: TransactionAttributionReport[],
  explorerUrl: string = PHAROS_ATLANTIC_EXPLORER_URL,
): string {
  const base = explorerUrl.replace(/\/+$/, "");
  const lines = [
    "| Tx Hash | Type | Classification | Block | Payer | Gas Fee (PROS) | Sender Δ (PROS) | Sponsor Pool Δ (PROS) | Quota Δ (PROS) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];

  for (const r of reports) {
    const link = `[\`${shortHex(r.txHash)}\`](${base}/tx/${r.txHash})`;
    const payerCell = r.payer ? `\`${shortHex(r.payer)}\`` : "— (Sender)";
    const senderDelta =
      r.senderBalanceDeltaWei !== null ? `${formatEther(r.senderBalanceDeltaWei)}` : "N/A";
    const sponsorDelta =
      r.sponsorPoolDeltaWei !== null ? `${formatEther(r.sponsorPoolDeltaWei)}` : "N/A";
    const quotaDelta =
      r.quotaDeltaWei !== null ? `${formatEther(r.quotaDeltaWei)}` : "N/A";

    lines.push(
      `| ${link} | \`${r.txType}\` | \`${r.classification}\` | \`${r.blockNumber}\` | ${payerCell} | \`${formatEther(r.totalFeeWei)}\` | \`${senderDelta}\` | \`${sponsorDelta}\` | \`${quotaDelta}\` |`,
    );
  }

  return lines.join("\n");
}
