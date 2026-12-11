import {
  concatHex,
  hashTypedData,
  isHex,
  numberToHex,
  padHex,
  size,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  BREEZE_DECISION_NAMES,
  BREEZE_POOL_ABI,
  CHALLENGE_DECISION_NAMES,
  CHALLENGE_SPONSOR_ABI,
  type BreezeDecisionName,
  type ChallengeDecisionName,
} from "./constants.js";

export const BREEZE_MODE_PER_SENDER = 0x00;
export const BREEZE_MODE_VOUCHER = 0x01;
export const BREEZE_PAYER_DATA_LEN_MODE0 = 33;
export const BREEZE_PAYER_DATA_LEN_MODE1 = 162;

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT128 = (1n << 128n) - 1n;
const SECP256K1N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1N_HALF =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export const BREEZE_VOUCHER_EIP712_TYPES = {
  Voucher: [
    { name: "tenantId", type: "bytes32" },
    { name: "sender", type: "address" },
    { name: "target", type: "address" },
    { name: "selector", type: "bytes4" },
    { name: "maxGasLimit", type: "uint64" },
    { name: "maxFeePerGas", type: "uint128" },
    { name: "epoch", type: "uint64" },
    { name: "salt", type: "bytes32" },
  ],
} as const;

export interface BreezeVoucherMessage {
  tenantId: Hex;
  sender: Address;
  target: Address;
  selector: Hex;
  maxGasLimit: bigint;
  maxFeePerGas: bigint;
  epoch: bigint;
  salt: Hex;
}

export interface SignMode1VoucherParams extends BreezeVoucherMessage {
  signerPrivateKey: Hex;
  chainId: bigint;
  verifyingContract: Address;
}

export interface SignedMode1Voucher {
  payerData: Hex;
  digest: Hex;
  signature: Hex;
  r: Hex;
  s: Hex;
  v: number;
}

export interface SponsorPaymentContext {
  chainId: bigint;
  sender: Address;
  nonce: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  effectivePriorityFeePerGas: bigint;
  calls: readonly {
    to: Address;
    value: bigint;
    data: Hex;
  }[];
  payerData: Hex;
}

export interface BreezePaymentPreview {
  allowed: boolean;
  decisionCode: number;
  decisionName: BreezeDecisionName | `Unknown(${number})`;
  reserveWei: bigint;
  remainingWei: bigint;
}

export interface ChallengePaymentPreview {
  allowed: boolean;
  decisionCode: number;
  decisionName: ChallengeDecisionName | `Unknown(${number})`;
  reserveWei: bigint;
  remainingWei: bigint;
}

function assertFixedBytes(hex: Hex, expectedBytes: number, label: string): Hex {
  if (!isHex(hex) || size(hex) !== expectedBytes) {
    throw new Error(
      `${label} must be an exact ${expectedBytes}-byte hex value (got ${isHex(hex) ? size(hex) : "non-hex"}).`,
    );
  }
  return hex;
}

function encodeFixedUint(value: bigint, byteSize: number, maxVal: bigint, label: string): Hex {
  if (value < 0n || value > maxVal) {
    throw new Error(`${label} out of range: must be between 0 and ${maxVal} (got ${value}).`);
  }
  return padHex(numberToHex(value), { size: byteSize });
}

/**
 * Encodes BreezePool Mode 0x00 (Per-Sender Budget) payerData:
 * exact 33 bytes: `bytes1(0x00) || bytes32(tenantId)`.
 */
export function encodeMode0PayerData(tenantId: Hex): Hex {
  const validTenantId = assertFixedBytes(tenantId, 32, "tenantId");
  const encoded = concatHex(["0x00", validTenantId]);
  if (size(encoded) !== BREEZE_PAYER_DATA_LEN_MODE0) {
    throw new Error(`Mode 0x00 payerData must be 33 bytes (got ${size(encoded)}).`);
  }
  return encoded;
}

/**
 * Computes the exact EIP-712 digest matching `BreezePool.voucherDigest(...)`.
 * Enforces uint64/uint128 bounds before hashing so callers never sign truncated values.
 */
export function computeBreezeVoucherDigest(params: {
  chainId: bigint;
  verifyingContract: Address;
  tenantId: Hex;
  sender: Address;
  target: Address;
  selector: Hex;
  maxGasLimit: bigint;
  maxFeePerGas: bigint;
  epoch: bigint;
  salt: Hex;
}): Hex {
  assertFixedBytes(params.tenantId, 32, "tenantId");
  assertFixedBytes(params.selector, 4, "selector");
  assertFixedBytes(params.salt, 32, "salt");
  if (params.maxGasLimit < 0n || params.maxGasLimit > MAX_UINT64) {
    throw new Error(`maxGasLimit exceeds uint64 max (${params.maxGasLimit}).`);
  }
  if (params.maxFeePerGas < 0n || params.maxFeePerGas > MAX_UINT128) {
    throw new Error(`maxFeePerGas exceeds uint128 max (${params.maxFeePerGas}).`);
  }
  if (params.epoch < 0n || params.epoch > MAX_UINT64) {
    throw new Error(`epoch exceeds uint64 max (${params.epoch}).`);
  }

  return hashTypedData({
    domain: {
      name: "BreezePool",
      version: "1",
      chainId: Number(params.chainId),
      verifyingContract: params.verifyingContract,
    },
    types: BREEZE_VOUCHER_EIP712_TYPES,
    primaryType: "Voucher",
    message: {
      tenantId: params.tenantId,
      sender: params.sender,
      target: params.target,
      selector: params.selector,
      maxGasLimit: params.maxGasLimit,
      maxFeePerGas: params.maxFeePerGas,
      epoch: params.epoch,
      salt: params.salt,
    },
  });
}

/**
 * Signs a BreezePool Mode 0x01 EIP-712 voucher and encodes the exact 162-byte payerData:
 * `0x01 || bytes32(tenantId) || uint64(epoch) || uint64(voucherMaxGasLimit) || uint128(voucherMaxFeePerGas) || bytes32(salt) || bytes65(r||s||v)`.
 *
 * Rejects any `maxFeePerGas > (1n << 128n) - 1n` before signing and enforces canonical low-s (`v` in {27, 28}).
 */
export async function signMode1VoucherPayerData(
  params: SignMode1VoucherParams,
): Promise<SignedMode1Voucher> {
  const tenantId = assertFixedBytes(params.tenantId, 32, "tenantId");
  const selector = assertFixedBytes(params.selector, 4, "selector");
  const salt = assertFixedBytes(params.salt, 32, "salt");

  const epochHex = encodeFixedUint(params.epoch, 8, MAX_UINT64, "epoch");
  const maxGasHex = encodeFixedUint(params.maxGasLimit, 8, MAX_UINT64, "maxGasLimit");
  const maxFeeHex = encodeFixedUint(params.maxFeePerGas, 16, MAX_UINT128, "maxFeePerGas");

  const digest = computeBreezeVoucherDigest({
    chainId: params.chainId,
    verifyingContract: params.verifyingContract,
    tenantId,
    sender: params.sender,
    target: params.target,
    selector,
    maxGasLimit: params.maxGasLimit,
    maxFeePerGas: params.maxFeePerGas,
    epoch: params.epoch,
    salt,
  });

  const account = privateKeyToAccount(params.signerPrivateKey);
  const rawSig = await account.sign({ hash: digest });

  const rHex = padHex(`0x${rawSig.slice(2, 66)}` as Hex, { size: 32 });
  let sBig = BigInt(`0x${rawSig.slice(66, 130)}`);
  let vNum = Number.parseInt(rawSig.slice(130, 132), 16);
  if (vNum === 0 || vNum === 1) {
    vNum += 27;
  }

  // Enforce canonical low-s (matching BreezePool SECP256K1N_HALF check)
  if (sBig > SECP256K1N_HALF) {
    sBig = SECP256K1N - sBig;
    vNum = vNum === 27 ? 28 : 27;
  }
  if (vNum !== 27 && vNum !== 28) {
    throw new Error(`Invalid ECDSA recovery id v=${vNum}; expected 27 or 28.`);
  }

  const sHex = padHex(numberToHex(sBig), { size: 32 });
  const vHex = numberToHex(vNum, { size: 1 });
  const signature = concatHex([rHex, sHex, vHex]);

  const payerData = concatHex([
    "0x01",
    tenantId,
    epochHex,
    maxGasHex,
    maxFeeHex,
    salt,
    signature,
  ]);

  if (size(payerData) !== BREEZE_PAYER_DATA_LEN_MODE1) {
    throw new Error(
      `Mode 0x01 payerData must be exactly 162 bytes (got ${size(payerData)}).`,
    );
  }

  return {
    payerData,
    digest,
    signature,
    r: rHex,
    s: sHex,
    v: vNum,
  };
}

/**
 * Calls `BreezePool.checkPayment(ctx)` (read-only) and decodes the Decision enum.
 */
export async function checkBreezePayment(
  publicClient: PublicClient,
  poolAddress: Address,
  ctx: SponsorPaymentContext,
): Promise<BreezePaymentPreview> {
  const [decisionRaw, reserveWei, remainingWei] = await publicClient.readContract({
    address: poolAddress,
    abi: BREEZE_POOL_ABI,
    functionName: "checkPayment",
    args: [ctx],
  });

  const decisionCode = Number(decisionRaw);
  const decisionName =
    BREEZE_DECISION_NAMES[decisionCode] ?? (`Unknown(${decisionCode})` as const);

  return {
    allowed: decisionCode === 0,
    decisionCode,
    decisionName,
    reserveWei,
    remainingWei,
  };
}

/**
 * Calls `ChallengeSponsor.checkPayment(ctx)` (read-only) and decodes the Decision enum.
 */
export async function checkChallengePayment(
  publicClient: PublicClient,
  sponsorAddress: Address,
  ctx: SponsorPaymentContext,
): Promise<ChallengePaymentPreview> {
  const [decisionRaw, reserveWei, remainingWei] = await publicClient.readContract({
    address: sponsorAddress,
    abi: CHALLENGE_SPONSOR_ABI,
    functionName: "checkPayment",
    args: [ctx],
  });

  const decisionCode = Number(decisionRaw);
  const decisionName =
    CHALLENGE_DECISION_NAMES[decisionCode] ?? (`Unknown(${decisionCode})` as const);

  return {
    allowed: decisionCode === 0,
    decisionCode,
    decisionName,
    reserveWei,
    remainingWei,
  };
}
