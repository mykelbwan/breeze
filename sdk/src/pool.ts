import { formatEther, formatGwei, type Address, type Hex, type PublicClient } from 'viem';
import {
  ERC165_INTERFACE_ID,
  ERC165_INVALID_ID,
  IERC165_ABI,
  ISPONSOR_INTERFACE_ID,
  SPONSOR_REGISTRY_ABI,
  SPONSOR_REGISTRY_ADDRESS,
} from './constants.js';

export interface Erc165ProbeReport {
  checked: boolean;
  supportsErc165: boolean | null;
  rejectsInvalidId: boolean | null;
  supportsISponsor: boolean | null;
  allPassed: boolean;
}

export interface SponsorPoolReport {
  sponsor: Address;
  registry: Address;
  payerType: 'EOA' | 'CONTRACT';
  codeSizeBytes: number;
  erc165: Erc165ProbeReport;
  directBalanceWei: bigint;
  lockedBalanceWei: bigint;
  pendingWithdrawalWei: bigint;
  withdrawalUnlockBlock: bigint;
  maxGasPriceWei: bigint;
  registryPaused: boolean;
  /** Estimated number of 200k-gas transactions covered at maxGasPriceWei. */
  estimatedTxRunway: bigint | null;
  healthy: boolean;
  warnings: string[];
  blockingReasons: string[];
}

async function runErc165Probe(
  publicClient: PublicClient,
  target: Address,
  interfaceId: Hex,
): Promise<boolean | null> {
  try {
    const result = await publicClient.readContract({
      address: target,
      abi: IERC165_ABI,
      functionName: 'supportsInterface',
      args: [interfaceId],
    });
    return Boolean(result);
  } catch {
    return null;
  }
}

/**
 * Inspects a Pharos 0x53 sponsor's on-chain readiness:
 * - Detects EOA vs Contract payer via eth_getCode
 * - Runs the 3 SponsorRegistry ERC-165 probes for contract payers
 * - Reads SponsorRegistry (lockedBalanceOf, withdrawalOf, maxGasPriceOf, paused)
 * - Reads eth_getBalance to distinguish direct PHRS balance from locked registry balance
 * - Flags blocking conditions and health warnings
 */
export async function inspectSponsorPool(
  publicClient: PublicClient,
  sponsorAddress: Address,
  registryAddress: Address = SPONSOR_REGISTRY_ADDRESS,
): Promise<SponsorPoolReport> {
  const [bytecode, directBalanceWei, lockedBalanceWei, withdrawalTuple, maxGasPriceWei, registryPaused] =
    await Promise.all([
      publicClient.getCode({ address: sponsorAddress }),
      publicClient.getBalance({ address: sponsorAddress }),
      publicClient.readContract({
        address: registryAddress,
        abi: SPONSOR_REGISTRY_ABI,
        functionName: 'lockedBalanceOf',
        args: [sponsorAddress],
      }),
      publicClient.readContract({
        address: registryAddress,
        abi: SPONSOR_REGISTRY_ABI,
        functionName: 'withdrawalOf',
        args: [sponsorAddress],
      }),
      publicClient.readContract({
        address: registryAddress,
        abi: SPONSOR_REGISTRY_ABI,
        functionName: 'maxGasPriceOf',
        args: [sponsorAddress],
      }),
      publicClient.readContract({
        address: registryAddress,
        abi: SPONSOR_REGISTRY_ABI,
        functionName: 'paused',
      }),
    ]);

  const codeHex = bytecode && bytecode !== '0x' ? bytecode : '0x';
  const codeSizeBytes = codeHex === '0x' ? 0 : (codeHex.length - 2) / 2;
  const payerType: 'EOA' | 'CONTRACT' = codeSizeBytes > 0 ? 'CONTRACT' : 'EOA';

  let erc165: Erc165ProbeReport = {
    checked: false,
    supportsErc165: null,
    rejectsInvalidId: null,
    supportsISponsor: null,
    allPassed: true,
  };

  if (payerType === 'CONTRACT') {
    const [supportsErc165, invalidResult, supportsISponsor] = await Promise.all([
      runErc165Probe(publicClient, sponsorAddress, ERC165_INTERFACE_ID),
      runErc165Probe(publicClient, sponsorAddress, ERC165_INVALID_ID),
      runErc165Probe(publicClient, sponsorAddress, ISPONSOR_INTERFACE_ID),
    ]);
    const rejectsInvalidId = invalidResult === null ? null : invalidResult === false;
    erc165 = {
      checked: true,
      supportsErc165,
      rejectsInvalidId,
      supportsISponsor,
      allPassed: supportsErc165 === true && rejectsInvalidId === true && supportsISponsor === true,
    };
  }

  const [pendingWithdrawalWei, withdrawalUnlockBlock] = withdrawalTuple;
  const warnings: string[] = [];
  const blockingReasons: string[] = [];

  if (registryPaused) {
    blockingReasons.push('SponsorRegistry is currently paused.');
  }

  if (pendingWithdrawalWei > 0n) {
    blockingReasons.push(
      `Pending withdrawal of ${formatEther(pendingWithdrawalWei)} PHRS (unlock block ${withdrawalUnlockBlock}) blocks all 0x53 sponsorship until claimed or cleared.`,
    );
  }

  if (lockedBalanceWei === 0n) {
    blockingReasons.push(
      `Sponsor has 0 PHRS locked in SponsorRegistry (${registryAddress}).`,
    );
    if (directBalanceWei > 0n) {
      warnings.push(
        `Sponsor holds ${formatEther(directBalanceWei)} PHRS in direct account balance, which does NOT fund 0x53 gas. Lock funds via SponsorRegistry.lock() / lockFor().`,
      );
    }
  }

  if (maxGasPriceWei === 0n) {
    blockingReasons.push('Sponsor maxGasPriceOf is 0 wei — no 0x53 transactions can pass fee cap admission.');
  }

  // Runway estimate assuming 200,000 gas per tx at maxGasPriceWei
  const estimatedTxRunway =
    maxGasPriceWei > 0n ? lockedBalanceWei / (maxGasPriceWei * 200_000n) : null;

  if (lockedBalanceWei > 0n && estimatedTxRunway !== null && estimatedTxRunway < 25n) {
    warnings.push(
      `Low locked balance (${formatEther(lockedBalanceWei)} PHRS) relative to maxGasPriceOf (${formatGwei(maxGasPriceWei)} gwei): ~${estimatedTxRunway} txs of 200k gas remaining. Risk of breaching water level W = M * G * P.`,
    );
  }

  if (payerType === 'CONTRACT' && !erc165.allPassed) {
    warnings.push(
      'Contract payer did not pass all 3 ERC-165 probes (0x01ffc9a7=true, 0xffffffff=false, 0x1e0cf379=true). Existing locked vaults may still execute willPay, but new lock()/lockFor() top-ups will fail under strict EIP ERC-165 registry validation.',
    );
  }

  return {
    sponsor: sponsorAddress,
    registry: registryAddress,
    payerType,
    codeSizeBytes,
    erc165,
    directBalanceWei,
    lockedBalanceWei,
    pendingWithdrawalWei,
    withdrawalUnlockBlock,
    maxGasPriceWei,
    registryPaused,
    estimatedTxRunway,
    healthy: blockingReasons.length === 0,
    warnings,
    blockingReasons,
  };
}
