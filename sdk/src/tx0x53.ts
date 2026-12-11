import {
  concatHex,
  keccak256,
  numberToHex,
  padHex,
  toRlp,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const TX_TYPE_SPONSORED = '0x53' as const;
export const PAYER_AUTH_MAGIC = '0x00' as const;

export type AccessListRlp = Array<[Address, Hex[]]>;

export interface SponsoredTxParams {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: Address | '0x';
  value: bigint;
  data: Hex;
  accessList?: AccessListRlp;
  payer: Address;
  payerData: Hex;
}

export interface PayerDigestParams {
  chainId: bigint;
  sender: Address;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
}

export interface EcdsaSignatureParts {
  yParity: bigint;
  r: bigint;
  s: bigint;
}

const toRlpUint = (v: bigint): Hex => (v === 0n ? '0x' : numberToHex(v));

/**
 * Computes payer_digest = keccak256(0x53 || 0x00 || rlp([
 *   chain_id, sender, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit
 * ]))
 */
export function computePayerDigest(params: PayerDigestParams): Hex {
  return keccak256(
    concatHex([
      TX_TYPE_SPONSORED,
      PAYER_AUTH_MAGIC,
      toRlp([
        toRlpUint(params.chainId),
        params.sender,
        toRlpUint(params.nonce),
        toRlpUint(params.maxPriorityFeePerGas),
        toRlpUint(params.maxFeePerGas),
        toRlpUint(params.gasLimit),
      ]),
    ]),
  );
}

/**
 * Signs payer_digest for an empty-code (EOA) payer, returning 65-byte r || s || y_parity
 * where y_parity is 0x00 or 0x01.
 */
export async function signEoaPayerData(
  payerPrivateKey: Hex,
  params: PayerDigestParams,
): Promise<Hex> {
  const account = privateKeyToAccount(payerPrivateKey);
  const digest = computePayerDigest(params);
  const sig = await account.sign({ hash: digest });
  const r = `0x${sig.slice(2, 66)}` as Hex;
  const s = `0x${sig.slice(66, 130)}` as Hex;
  const rawV = Number.parseInt(sig.slice(130, 132), 16);
  const yParity = rawV >= 27 ? rawV - 27 : rawV;
  return concatHex([
    padHex(r, { size: 32 }),
    padHex(s, { size: 32 }),
    yParity === 0 ? '0x00' : '0x01',
  ]);
}

/**
 * Computes sender_digest = keccak256(0x53 || rlp([
 *   chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit,
 *   to, value, data, access_list, payer, payer_data
 * ]))
 */
export function computeSenderDigest(tx: SponsoredTxParams): Hex {
  return keccak256(
    concatHex([
      TX_TYPE_SPONSORED,
      toRlp([
        toRlpUint(tx.chainId),
        toRlpUint(tx.nonce),
        toRlpUint(tx.maxPriorityFeePerGas),
        toRlpUint(tx.maxFeePerGas),
        toRlpUint(tx.gasLimit),
        tx.to,
        toRlpUint(tx.value),
        tx.data,
        tx.accessList ?? [],
        tx.payer,
        tx.payerData,
      ]),
    ]),
  );
}

/**
 * Serializes the 14-field 0x53 raw transaction envelope from unsigned fields + sender ECDSA signature.
 */
export function encodeSignedSponsoredTx(
  tx: SponsoredTxParams,
  sig: EcdsaSignatureParts,
): { rawTx: Hex; txHash: Hex } {
  const rawTx = concatHex([
    TX_TYPE_SPONSORED,
    toRlp([
      toRlpUint(tx.chainId),
      toRlpUint(tx.nonce),
      toRlpUint(tx.maxPriorityFeePerGas),
      toRlpUint(tx.maxFeePerGas),
      toRlpUint(tx.gasLimit),
      tx.to,
      toRlpUint(tx.value),
      tx.data,
      tx.accessList ?? [],
      tx.payer,
      tx.payerData,
      toRlpUint(sig.yParity),
      toRlpUint(sig.r),
      toRlpUint(sig.s),
    ]),
  ]);

  return { rawTx, txHash: keccak256(rawTx) };
}

/**
 * Signs sender_digest and serializes the final 14-field 0x53 raw transaction
 * ready for eth_sendRawTransaction.
 */
export async function signAndEncodeSponsoredTx(
  senderPrivateKey: Hex,
  tx: SponsoredTxParams,
): Promise<{ rawTx: Hex; txHash: Hex; senderDigest: Hex }> {
  const senderAccount = privateKeyToAccount(senderPrivateKey);
  const senderDigest = computeSenderDigest(tx);
  const sig = await senderAccount.sign({ hash: senderDigest });

  const r = BigInt(`0x${sig.slice(2, 66)}`);
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const rawV = Number.parseInt(sig.slice(130, 132), 16);
  const yParity = BigInt(rawV >= 27 ? rawV - 27 : rawV);

  const { rawTx, txHash } = encodeSignedSponsoredTx(tx, { yParity, r, s });
  return { rawTx, txHash, senderDigest };
}
