// @ts-ignore: Node test modules are available in the runtime, but @types/node is not part of this project's TypeScript config.
import assert from "node:assert/strict";
// @ts-ignore: Node test modules are available in the runtime, but @types/node is not part of this project's TypeScript config.
import test from "node:test";
import { recoverAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  computePayerDigest,
  computeSenderDigest,
  encodeSignedSponsoredTx,
  signAndEncodeSponsoredTx,
  signEoaPayerData,
  type SponsoredTxParams,
} from "./tx0x53.js";

/**
 * Official test vector from PharosNetwork/pharos-proposal/proposals/sponsored_transaction.md
 * (reproduced in docs/pharos-sponsored-tx-quickstart.md Section 4).
 */
test("matches official Pharos 0x53 test vector byte-for-byte", () => {
  const chainId = 1337n;
  const nonce = 0n;
  const maxPriorityFeePerGas = 1n;
  const maxFeePerGas = 10n;
  const gasLimit = 50_000n;
  const to = "0x" as const;
  const value = 0n;
  const data = "0x6000" as Hex;
  const accessList = [] as [];
  const sender = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a" as const;
  const payer = "0x1563915e194d8cfba1943570603f7606a3115508" as const;

  const expectedPayerDigest =
    "0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143" as Hex;
  const payerData =
    "0x8db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f00" as Hex;
  const expectedSenderDigest =
    "0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761" as Hex;
  const expectedSignedTx =
    "0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb" as Hex;
  const expectedTxHash =
    "0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe" as Hex;

  // 1. payer_digest
  const payerDigest = computePayerDigest({
    chainId,
    sender,
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
  });
  assert.equal(payerDigest, expectedPayerDigest);

  // 2. sender_digest
  const tx: SponsoredTxParams = {
    chainId,
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    to,
    value,
    data,
    accessList,
    payer,
    payerData,
  };
  const senderDigest = computeSenderDigest(tx);
  assert.equal(senderDigest, expectedSenderDigest);

  // 3. signed_transaction & transaction_hash (sender signature from official vector)
  const { rawTx, txHash } = encodeSignedSponsoredTx(tx, {
    yParity: 1n,
    r: 0x95792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0n,
    s: 0x4ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441ebn,
  });
  assert.equal(rawTx, expectedSignedTx);
  assert.equal(txHash, expectedTxHash);
});

test("signEoaPayerData and signAndEncodeSponsoredTx produce valid recoverable 0x53 signatures", async () => {
  const senderPk =
    "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex;
  const payerPk =
    "0x2222222222222222222222222222222222222222222222222222222222222222" as Hex;

  const senderAccount = privateKeyToAccount(senderPk);
  const payerAccount = privateKeyToAccount(payerPk);

  const payerData = await signEoaPayerData(payerPk, {
    chainId: 688689n,
    sender: senderAccount.address,
    nonce: 3n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 20_000_000_000n,
    gasLimit: 120_000n,
  });

  // 65 bytes = 0x + 130 hex chars
  assert.equal(payerData.length, 132);
  const yParityByte = payerData.slice(130, 132);
  assert.ok(yParityByte === "00" || yParityByte === "01");

  // Verify payer recovery from payerData
  const payerDigest = computePayerDigest({
    chainId: 688689n,
    sender: senderAccount.address,
    nonce: 3n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 20_000_000_000n,
    gasLimit: 120_000n,
  });
  const recoveredPayer = await recoverAddress({
    hash: payerDigest,
    signature: {
      r: `0x${payerData.slice(2, 66)}` as Hex,
      s: `0x${payerData.slice(66, 130)}` as Hex,
      yParity: yParityByte === "00" ? 0 : 1,
    },
  });
  assert.equal(
    recoveredPayer.toLowerCase(),
    payerAccount.address.toLowerCase(),
  );

  // Verify signed 0x53 envelope prefix
  const { rawTx, txHash, senderDigest } = await signAndEncodeSponsoredTx(
    senderPk,
    {
      chainId: 688689n,
      nonce: 3n,
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: 20_000_000_000n,
      gasLimit: 120_000n,
      to: "0x8c8bd92385a2945b1c9dc3e6e33b4b24e09c0983",
      value: 0n,
      data: "0x5c36b186",
      payer: payerAccount.address,
      payerData,
    },
  );
  assert.ok(rawTx.startsWith("0x53"));
  assert.equal(txHash.length, 66);
  assert.equal(senderDigest.length, 66);
});
