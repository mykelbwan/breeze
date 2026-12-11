import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
  formatEther,
  formatGwei,
  numberToHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  ISPONSOR_ABI,
  PHAROS_ATLANTIC_CHAIN_ID,
  REFERENCE_APP_ABI,
  SPONSOR_REGISTRY_ADDRESS,
  TARGETED_SPONSOR_ABI,
} from './constants.js';
import { inspectSponsorPool, type SponsorPoolReport } from './pool.js';

export type PreflightCheckStatus = 'PASS' | 'WARN' | 'FAIL' | 'SKIP';

export interface PreflightCheckItem {
  name: string;
  status: PreflightCheckStatus;
  summary: string;
  details?: Record<string, unknown>;
}

export interface PreflightParams {
  sender: Address;
  payer: Address;
  to: Address;
  data?: Hex;
  value?: bigint;
  payerData?: Hex;
  nonce?: bigint;
  gasLimit?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  /** Optional hard cap on gas limit enforced by the guard. */
  maxGasCap?: bigint;
  /** Override SponsorRegistry address (defaults to confirmed Atlantic address). */
  registryAddress?: Address;
  /** Optional extra ABIs used to decode target custom errors. */
  targetAbi?: Abi;
}

export interface PreflightReport {
  ok: boolean;
  checks: PreflightCheckItem[];
  pool: SponsorPoolReport;
  estimatedGas: bigint | null;
  payerAwareEstimate: boolean;
  recommendedGasLimit: bigint | null;
  gasRecommendationFormula: string | null;
  suppliedGasLimit: bigint | null;
  effectiveGasPrice: bigint;
  maxFeePerGas: bigint;
  /** Excess upfront sponsor budget reserved at current baseFee/effectiveGasPrice when gasLimit is over-padded. */
  excessBudgetReservationWei: bigint;
  /** Excess upfront sponsor budget reserved at maxFeePerGas when gasLimit is over-padded. */
  excessMaxBudgetReservationWei: bigint;
  warnings: string[];
  blockingReasons: string[];
}

function extractRevertData(err: unknown): Hex | null {
  if (err instanceof BaseError) {
    const walked = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (walked instanceof ContractFunctionRevertedError && walked.raw) {
      return walked.raw;
    }
    const raw = (err as { data?: unknown }).data;
    if (typeof raw === 'string' && raw.startsWith('0x') && raw.length >= 10) {
      return raw as Hex;
    }
    if (err.cause) {
      return extractRevertData(err.cause);
    }
  }
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.data === 'string' && rec.data.startsWith('0x') && rec.data.length >= 10) {
      return rec.data as Hex;
    }
    if (rec.cause) return extractRevertData(rec.cause);
  }
  return null;
}

function extractConciseError(err: unknown): string {
  if (err instanceof BaseError) {
    const line = (err.details || err.shortMessage || err.message).split('\n')[0]?.trim();
    return line || 'RPC execution reverted';
  }
  if (err instanceof Error) {
    return err.message.split('\n')[0]?.trim() || 'RPC execution reverted';
  }
  return String(err).split('\n')[0]?.trim() || 'RPC execution reverted';
}

function decodeRevertReason(err: unknown, extraAbi?: Abi): { selector: Hex | null; decoded: string } {
  const raw = extractRevertData(err);
  if (!raw) {
    return { selector: null, decoded: extractConciseError(err) };
  }
  const selector = raw.slice(0, 10) as Hex;
  const abis: Abi[] = [...(extraAbi ? [extraAbi] : []), REFERENCE_APP_ABI as unknown as Abi];

  for (const abi of abis) {
    try {
      const decoded = decodeErrorResult({ abi, data: raw });
      const argsStr = decoded.args?.length ? decoded.args.map(String).join(', ') : '';
      return {
        selector,
        decoded: `${decoded.errorName}(${argsStr}) [${selector}]`,
      };
    } catch {
      // Try next ABI
    }
  }

  return { selector, decoded: `Custom revert ${raw}` };
}

function extractFullErrorText(err: unknown): string {
  if (err instanceof BaseError) {
    return `${err.shortMessage} ${err.details ?? ''} ${err.message}`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

function isWaterLevelError(text: string): boolean {
  return (
    text.includes('TX_SPONSOR_BELOW_WATER_LEVEL') ||
    /errcode[^0-9]*164/i.test(text) ||
    text.includes('below water level')
  );
}

/**
 * Read-only, zero-gas 0x53 Preflight Guard & Gas-Limit Auditor.
 * Validates:
 * 1. Sponsor Pool & Payer readiness (including TargetedSponsor allowlist)
 * 2. Target Revert Shield (eth_call decoding ZeroInput() and custom errors)
 * 3. Policy Dry-Run (ISponsor.willPay(PaymentContext))
 * 4. Gas-Limit Auditor & payer-aware eth_estimateGas (decoding errcode 164 / water-level rule & upfront sponsor budget reservation)
 */
export async function preflightCheck(
  publicClient: PublicClient,
  params: PreflightParams,
): Promise<PreflightReport> {
  const data: Hex = params.data ?? '0x';
  const value: bigint = params.value ?? 0n;
  const payerData: Hex = params.payerData ?? '0x';
  const registryAddress = params.registryAddress ?? SPONSOR_REGISTRY_ADDRESS;

  const checks: PreflightCheckItem[] = [];
  const warnings: string[] = [];
  const blockingReasons: string[] = [];

  // ---------------------------------------------------------------------------
  // 1. Pool & Payer Check
  // ---------------------------------------------------------------------------
  const pool = await inspectSponsorPool(publicClient, params.payer, registryAddress);
  warnings.push(...pool.warnings);
  blockingReasons.push(...pool.blockingReasons);

  checks.push({
    name: 'Sponsor Pool & Registry Health',
    status: pool.blockingReasons.length > 0 ? 'FAIL' : pool.warnings.length > 0 ? 'WARN' : 'PASS',
    summary:
      pool.blockingReasons.length > 0
        ? pool.blockingReasons.join(' ')
        : `${pool.payerType} sponsor ready: ${formatEther(pool.lockedBalanceWei)} PHRS locked, maxGasPrice ${formatGwei(pool.maxGasPriceWei)} gwei.`,
    details: {
      payerType: pool.payerType,
      lockedBalanceWei: pool.lockedBalanceWei.toString(),
      directBalanceWei: pool.directBalanceWei.toString(),
      pendingWithdrawalWei: pool.pendingWithdrawalWei.toString(),
      maxGasPriceWei: pool.maxGasPriceWei.toString(),
    },
  });

  if (pool.payerType === 'EOA') {
    const byteLen = payerData === '0x' ? 0 : (payerData.length - 2) / 2;
    if (byteLen !== 65) {
      const msg = `EOA payer requires 65-byte payerData (r || s || y_parity), received ${byteLen} bytes.`;
      blockingReasons.push(msg);
      checks.push({ name: 'EOA Payer Authorization Data', status: 'FAIL', summary: msg });
    } else {
      const yParity = payerData.slice(130, 132).toLowerCase();
      if (yParity !== '00' && yParity !== '01') {
        const msg = `EOA payerData y_parity byte must be 0x00 or 0x01, got 0x${yParity}.`;
        blockingReasons.push(msg);
        checks.push({ name: 'EOA Payer Authorization Data', status: 'FAIL', summary: msg });
      } else {
        checks.push({
          name: 'EOA Payer Authorization Data',
          status: 'PASS',
          summary: 'Valid 65-byte EOA payer signature layout (r || s || y_parity).',
        });
      }
    }
  } else {
    // Check if contract payer exposes TargetedSponsor.sponsoredTarget(address) -> address
    try {
      const allowlisted = await publicClient.readContract({
        address: params.payer,
        abi: TARGETED_SPONSOR_ABI,
        functionName: 'sponsoredTarget',
        args: [params.to],
      });
      const isAllowed =
        allowlisted !== zeroAddress && allowlisted.toLowerCase() === params.to.toLowerCase();
      if (!isAllowed) {
        const msg = `Target ${params.to} is NOT allowlisted on TargetedSponsor ${params.payer} (sponsoredTarget returned ${allowlisted}).`;
        blockingReasons.push(msg);
        checks.push({ name: 'TargetedSponsor Allowlist', status: 'FAIL', summary: msg });
      } else {
        checks.push({
          name: 'TargetedSponsor Allowlist',
          status: 'PASS',
          summary: `Target ${params.to} is allowlisted on ${params.payer}.`,
        });
      }
    } catch {
      // Contract payer does not expose sponsoredTarget(address); willPay dry-run validates policy
      checks.push({
        name: 'TargetedSponsor Allowlist',
        status: 'SKIP',
        summary: 'Sponsor contract does not expose sponsoredTarget(address); delegating policy check to willPay.',
      });
    }
  }

  // Fee cap check against SponsorRegistry.maxGasPriceOf
  const chainGasPrice = await publicClient.getGasPrice().catch(() => 1_000_000_000n);
  const maxFeePerGas = params.maxFeePerGas ?? (pool.maxGasPriceWei > 0n ? pool.maxGasPriceWei : chainGasPrice);
  const maxPriorityFeePerGas = params.maxPriorityFeePerGas ?? 0n;
  const effectiveGasPrice = chainGasPrice < maxFeePerGas ? chainGasPrice : maxFeePerGas;

  if (pool.maxGasPriceWei > 0n && maxFeePerGas > pool.maxGasPriceWei) {
    const msg = `maxFeePerGas (${formatGwei(maxFeePerGas)} gwei) exceeds sponsor maxGasPriceOf (${formatGwei(pool.maxGasPriceWei)} gwei). Admission will reject.`;
    blockingReasons.push(msg);
    checks.push({ name: 'Sponsor MaxGasPrice Cap', status: 'FAIL', summary: msg });
  }

  // ---------------------------------------------------------------------------
  // 2. Target Revert Shield (eth_call before broadcast)
  // ---------------------------------------------------------------------------
  let targetRevertDecoded: string | null = null;
  try {
    await publicClient.call({
      account: params.sender,
      to: params.to,
      data,
      value,
    });
    checks.push({
      name: 'Target Revert Shield',
      status: 'PASS',
      summary: `Target call to ${params.to} succeeded in eth_call simulation.`,
    });
  } catch (err) {
    const { selector, decoded } = decodeRevertReason(err, params.targetAbi);
    targetRevertDecoded = decoded;
    const msg = `Target call reverted in simulation: ${decoded}. Blocked to prevent wasting sponsor quota and payer gas.`;
    blockingReasons.push(msg);
    checks.push({
      name: 'Target Revert Shield',
      status: 'FAIL',
      summary: msg,
      details: { selector, decoded },
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Policy Dry-Run (ISponsor.willPay(PaymentContext))
  // ---------------------------------------------------------------------------
  const nonce =
    params.nonce ?? BigInt(await publicClient.getTransactionCount({ address: params.sender }));
  const chainId = BigInt(publicClient.chain?.id ?? PHAROS_ATLANTIC_CHAIN_ID);
  const dryRunGasLimit = params.gasLimit ?? 200_000n;

  if (pool.payerType === 'CONTRACT') {
    const willPayData = encodeFunctionData({
      abi: ISPONSOR_ABI,
      functionName: 'willPay',
      args: [
        {
          chainId,
          sender: params.sender,
          nonce,
          gasLimit: dryRunGasLimit,
          maxFeePerGas,
          maxPriorityFeePerGas,
          calls: [{ to: params.to, value, data }],
          payerData,
        },
      ],
    });

    try {
      const rawReturn = await publicClient.call({
        account: params.sender,
        to: params.payer,
        data: willPayData,
        gasPrice: effectiveGasPrice,
      });

      const willing = rawReturn.data
        ? decodeFunctionResult({
            abi: ISPONSOR_ABI,
            functionName: 'willPay',
            data: rawReturn.data,
          })
        : false;

      if (willing) {
        checks.push({
          name: 'Policy Dry-Run (ISponsor.willPay)',
          status: 'PASS',
          summary: `Sponsor ${params.payer} returned willPay(...) == true.`,
        });
      } else {
        const msg = `Sponsor ${params.payer} returned willPay(...) == false (policy rejected).`;
        blockingReasons.push(msg);
        checks.push({ name: 'Policy Dry-Run (ISponsor.willPay)', status: 'FAIL', summary: msg });
      }
    } catch (err) {
      const { selector, decoded } = decodeRevertReason(err);
      const msg = `ISponsor.willPay reverted: ${decoded}`;
      blockingReasons.push(msg);
      checks.push({
        name: 'Policy Dry-Run (ISponsor.willPay)',
        status: 'FAIL',
        summary: msg,
        details: { selector, decoded },
      });
    }
  } else {
    checks.push({
      name: 'Policy Dry-Run (ISponsor.willPay)',
      status: 'SKIP',
      summary: 'Skipped for EOA payer (uses 65-byte ECDSA payer_digest authorization).',
    });
  }

  // ---------------------------------------------------------------------------
  // 4. Gas-Limit Auditor & payer-Aware Estimation
  // ---------------------------------------------------------------------------
  let estimatedGas: bigint | null = null;
  let payerAwareEstimate = false;
  let waterLevelDiagnosed = false;

  const baseTxObj: Record<string, unknown> = {
    from: params.sender,
    to: params.to,
    data,
    value: numberToHex(value),
  };

  try {
    // First attempt payer-aware eth_estimateGas (on Pharos Atlantic this already includes willPay gas)
    const estHex = (await publicClient.request({
      method: 'eth_estimateGas' as never,
      params: [{ ...baseTxObj, payer: params.payer, payerData }] as never,
    })) as Hex;
    estimatedGas = BigInt(estHex);
    payerAwareEstimate = true;
  } catch (err) {
    const errText = extractFullErrorText(err);
    if (isWaterLevelError(errText)) {
      waterLevelDiagnosed = true;
      const msg =
        'RPC returned errcode 164 (TX_SPONSOR_BELOW_WATER_LEVEL): sponsor locked balance is below the Pharos water level W = M * G * P (max txs/block * max gas/tx * max_gasprice). Note that SponsorRegistry top-ups in block N take effect at block N + 1 due to block N - 1 validation lag.';
      blockingReasons.push(msg);
      checks.push({ name: 'Gas-Limit Auditor & Water Level', status: 'FAIL', summary: msg });
    } else {
      // Fallback to standard eth_estimateGas if RPC rejects custom payer field
      try {
        const estHex = (await publicClient.request({
          method: 'eth_estimateGas' as never,
          params: [baseTxObj] as never,
        })) as Hex;
        estimatedGas = BigInt(estHex);
        payerAwareEstimate = false;
      } catch (fallbackErr) {
        const fallbackText = extractFullErrorText(fallbackErr);
        if (isWaterLevelError(fallbackText)) {
          waterLevelDiagnosed = true;
          const msg =
            'RPC returned errcode 164 (TX_SPONSOR_BELOW_WATER_LEVEL): sponsor locked balance is below W = M * G * P (and top-ups lag by 1 block from N - 1).';
          blockingReasons.push(msg);
          checks.push({ name: 'Gas-Limit Auditor & Water Level', status: 'FAIL', summary: msg });
        } else {
          const reason =
            targetRevertDecoded ?? decodeRevertReason(fallbackErr, params.targetAbi).decoded;
          checks.push({
            name: 'Gas-Limit Auditor & Water Level',
            status: 'WARN',
            summary: `Gas estimation unavailable because target call reverts (${reason}).`,
          });
        }
      }
    }
  }

  // Lean safety margin: +20% capped at +30,000 gas to prevent excessive upfront sponsor budget
  // reservation that can trip willPay daily/per-tx caps and force the sender to pay gas on-chain.
  // Only add 25k willPay overhead if RPC lacked payer-aware estimation.
  let recommendedGasLimit: bigint | null = null;
  let gasRecommendationFormula: string | null = null;

  if (estimatedGas !== null) {
    const willPayOverhead = !payerAwareEstimate && pool.payerType === 'CONTRACT' ? 25_000n : 0n;
    const baseGas = estimatedGas + willPayOverhead;
    const rawMargin = (baseGas * 20n) / 100n;
    const cappedMargin = rawMargin > 30_000n ? 30_000n : rawMargin;
    recommendedGasLimit = baseGas + cappedMargin;
    gasRecommendationFormula = payerAwareEstimate
      ? `${estimatedGas} (payer-aware, includes willPay) + ${cappedMargin} (min(20%, 30k)) = ${recommendedGasLimit}`
      : `${estimatedGas} (base) + ${willPayOverhead} (willPay) + ${cappedMargin} (min(20%, 30k)) = ${recommendedGasLimit}`;
  }

  const suppliedGasLimit = params.gasLimit ?? null;
  let excessBudgetReservationWei = 0n;
  let excessMaxBudgetReservationWei = 0n;

  if (!waterLevelDiagnosed && estimatedGas !== null && recommendedGasLimit !== null) {
    let gasStatus: PreflightCheckStatus = 'PASS';
    const notes: string[] = [
      `Estimated gas: ${estimatedGas} (${payerAwareEstimate ? 'payer-aware' : 'fallback'}), recommended gasLimit: ${recommendedGasLimit} [${gasRecommendationFormula}].`,
    ];

    if (params.maxGasCap !== undefined) {
      const checkGas = suppliedGasLimit ?? recommendedGasLimit;
      if (checkGas > params.maxGasCap) {
        gasStatus = 'FAIL';
        const msg = `Gas limit ${checkGas} exceeds configured maxGasCap (${params.maxGasCap}).`;
        blockingReasons.push(msg);
        notes.push(msg);
      }
    }

    if (suppliedGasLimit !== null) {
      if (suppliedGasLimit < estimatedGas) {
        gasStatus = 'FAIL';
        const msg = `Supplied gasLimit (${suppliedGasLimit}) is below estimated gas (${estimatedGas}) and will run OutOfGas.`;
        blockingReasons.push(msg);
        notes.push(msg);
      } else if (suppliedGasLimit > (recommendedGasLimit * 150n) / 100n) {
        if (gasStatus === 'PASS') gasStatus = 'WARN';
        const excessGas = suppliedGasLimit - recommendedGasLimit;
        excessBudgetReservationWei = excessGas * effectiveGasPrice;
        excessMaxBudgetReservationWei = excessGas * maxFeePerGas;
        const msg = `Excessive gasLimit padding (${suppliedGasLimit} vs recommended ${recommendedGasLimit}, +${excessGas} gas): locks ${formatEther(excessBudgetReservationWei)} PHRS excess upfront budget @ ${formatGwei(effectiveGasPrice)} gwei baseFee (${formatEther(excessMaxBudgetReservationWei)} PHRS @ ${formatGwei(maxFeePerGas)} gwei maxFeePerGas), risking willPay cap rejection and sender-paid fallback.`;
        warnings.push(msg);
        notes.push(msg);
      }
    }

    checks.push({
      name: 'Gas-Limit Auditor & Water Level',
      status: gasStatus,
      summary: notes.join(' '),
      details: {
        estimatedGas: estimatedGas.toString(),
        recommendedGasLimit: recommendedGasLimit.toString(),
        suppliedGasLimit: suppliedGasLimit?.toString() ?? null,
        effectiveGasPriceWei: effectiveGasPrice.toString(),
        maxFeePerGasWei: maxFeePerGas.toString(),
        excessBudgetReservationWei: excessBudgetReservationWei.toString(),
        excessMaxBudgetReservationWei: excessMaxBudgetReservationWei.toString(),
      },
    });
  }

  return {
    ok: blockingReasons.length === 0,
    checks,
    pool,
    estimatedGas,
    payerAwareEstimate,
    recommendedGasLimit,
    gasRecommendationFormula,
    suppliedGasLimit,
    effectiveGasPrice,
    maxFeePerGas,
    excessBudgetReservationWei,
    excessMaxBudgetReservationWei,
    warnings,
    blockingReasons,
  };
}
