import assert from "node:assert/strict";
import test from "node:test";
import {
  concatHex,
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  parseAbiParameters,
  recoverAddress,
  size,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  BREEZE_DECISION_NAMES,
  BREEZE_POOL_ABI,
  BREEZE_POOL_ADDRESS,
  CHALLENGE_SPONSOR_ABI,
  CHALLENGE_SPONSOR_ADDRESS,
  PHAROS_ATLANTIC_CHAIN_ID,
  REFERENCE_APP_ADDRESS,
} from "./constants.js";
import {
  computeBreezeVoucherDigest,
  encodeMode0PayerData,
  signMode1VoucherPayerData,
} from "./breezePool.js";
import { extractSponsoredQuotaLog } from "./attribution.js";

const SECP256K1N_HALF =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

const TEST_SIGNER_PK: Hex =
  "0x00000000000000000000000000000000000000000000000000000000000a11ce";
const TEST_TENANT_ID: Hex = keccak256(toHex("breeze-tenant-a"));
const TEST_SENDER: Address = "0x1000000000000000000000000000000000000001";
const TEST_SALT: Hex = keccak256(toHex("voucher-salt-1"));
const SEL_RUN: Hex = "0xa444f5e9"; // run(uint256)

test("Mode 0x00 payerData encodes exact 33 bytes (0x00 || tenantId)", () => {
  const encoded = encodeMode0PayerData(TEST_TENANT_ID);
  assert.equal(size(encoded), 33);
  assert.equal(encoded.slice(0, 4), "0x00");
  assert.equal(`0x${encoded.slice(4)}`, TEST_TENANT_ID);

  assert.throws(() => encodeMode0PayerData("0x1234" as Hex), /32-byte/);
});

test("Mode 0x01 voucher encodes exact 162 bytes, enforces uint128 guard & low-s, and matches Solidity EIP-712 digest", async () => {
  const maxGasLimit = 150_000n;
  const maxFeePerGas = 10_000_000_000n; // 10 gwei
  const epoch = 1n;

  // 1. uint128 overflow guard must throw BEFORE signing
  const overUint128 = 1n << 128n;
  await assert.rejects(
    () =>
      signMode1VoucherPayerData({
        signerPrivateKey: TEST_SIGNER_PK,
        chainId: BigInt(PHAROS_ATLANTIC_CHAIN_ID),
        verifyingContract: BREEZE_POOL_ADDRESS,
        tenantId: TEST_TENANT_ID,
        sender: TEST_SENDER,
        target: REFERENCE_APP_ADDRESS,
        selector: SEL_RUN,
        maxGasLimit,
        maxFeePerGas: overUint128,
        epoch,
        salt: TEST_SALT,
      }),
    /out of range|uint128/i,
  );

  // 2. Sign valid voucher and verify exact 162-byte layout
  const signed = await signMode1VoucherPayerData({
    signerPrivateKey: TEST_SIGNER_PK,
    chainId: BigInt(PHAROS_ATLANTIC_CHAIN_ID),
    verifyingContract: BREEZE_POOL_ADDRESS,
    tenantId: TEST_TENANT_ID,
    sender: TEST_SENDER,
    target: REFERENCE_APP_ADDRESS,
    selector: SEL_RUN,
    maxGasLimit,
    maxFeePerGas,
    epoch,
    salt: TEST_SALT,
  });

  assert.equal(size(signed.payerData), 162);
  assert.equal(signed.payerData.slice(0, 4), "0x01");
  assert.equal(`0x${signed.payerData.slice(4, 68)}`, TEST_TENANT_ID);
  assert.equal(BigInt(`0x${signed.payerData.slice(68, 84)}`), epoch);
  assert.equal(BigInt(`0x${signed.payerData.slice(84, 100)}`), maxGasLimit);
  assert.equal(BigInt(`0x${signed.payerData.slice(100, 132)}`), maxFeePerGas);
  assert.equal(`0x${signed.payerData.slice(132, 196)}`, TEST_SALT);

  // Low-s and canonical v checks
  assert.ok(BigInt(signed.s) <= SECP256K1N_HALF, "signature s must be low-s");
  assert.ok(signed.v === 27 || signed.v === 28, "signature v must be 27 or 28");

  // Recover signer from digest + signature
  const recovered = await recoverAddress({
    hash: signed.digest,
    signature: signed.signature,
  });
  const expectedSigner = privateKeyToAccount(TEST_SIGNER_PK).address;
  assert.equal(recovered.toLowerCase(), expectedSigner.toLowerCase());

  // 3. Independent Solidity-equivalent EIP-712 digest parity check
  const domainTypehash = keccak256(
    toHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
  );
  const domainSeparator = keccak256(
    encodeAbiParameters(
      parseAbiParameters("bytes32, bytes32, bytes32, uint256, address"),
      [
        domainTypehash,
        keccak256(toHex("BreezePool")),
        keccak256(toHex("1")),
        BigInt(PHAROS_ATLANTIC_CHAIN_ID),
        BREEZE_POOL_ADDRESS,
      ],
    ),
  );
  const voucherTypehash = keccak256(
    toHex(
      "Voucher(bytes32 tenantId,address sender,address target,bytes4 selector,uint64 maxGasLimit,uint128 maxFeePerGas,uint64 epoch,bytes32 salt)",
    ),
  );
  const structHash = keccak256(
    encodeAbiParameters(
      parseAbiParameters(
        "bytes32, bytes32, address, address, bytes4, uint64, uint128, uint64, bytes32",
      ),
      [
        voucherTypehash,
        TEST_TENANT_ID,
        TEST_SENDER,
        REFERENCE_APP_ADDRESS,
        SEL_RUN,
        maxGasLimit,
        maxFeePerGas,
        epoch,
        TEST_SALT,
      ],
    ),
  );
  const solidityDigest = keccak256(concatHex(["0x1901", domainSeparator, structHash]));

  assert.equal(signed.digest, solidityDigest);
  assert.equal(
    computeBreezeVoucherDigest({
      chainId: BigInt(PHAROS_ATLANTIC_CHAIN_ID),
      verifyingContract: BREEZE_POOL_ADDRESS,
      tenantId: TEST_TENANT_ID,
      sender: TEST_SENDER,
      target: REFERENCE_APP_ADDRESS,
      selector: SEL_RUN,
      maxGasLimit,
      maxFeePerGas,
      epoch,
      salt: TEST_SALT,
    }),
    solidityDigest,
  );
});

test("Audit L4: extractSponsoredQuotaLog rejects non-0x53 direct willPay calls and payer mismatches", () => {
  const breezeTopics = encodeEventTopics({
    abi: BREEZE_POOL_ABI,
    eventName: "TenantQuotaReserved",
    args: {
      tenantId: TEST_TENANT_ID,
      sender: TEST_SENDER,
      nonce: 7n,
    },
  });
  const breezeData = encodeAbiParameters(
    parseAbiParameters("uint8, uint256, uint256"),
    [0, 500_000_000_000_000n, 999_500_000_000_000_000n],
  );
  const breezeLog = {
    address: BREEZE_POOL_ADDRESS,
    topics: breezeTopics as Hex[],
    data: breezeData,
    logIndex: "0x0" as Hex,
  };

  // Case 1: Plain EIP-1559 (type 0x02) direct call to willPay -> MUST NOT attribute as sponsored
  const directCall = extractSponsoredQuotaLog(
    { type: "0x2", payer: undefined, logs: [breezeLog] },
    BREEZE_POOL_ADDRESS,
  );
  assert.equal(directCall.isSponsored0x53, false);
  assert.equal(directCall.attributedQuotaLog, null);
  assert.equal(directCall.nonSponsoredDirectWillPayCall, true);
  assert.ok(directCall.rawQuotaLog?.kind === "TenantQuotaReserved");

  // Case 2: 0x53 tx with mismatched payer -> MUST NOT attribute
  const wrongPayer = extractSponsoredQuotaLog(
    { type: "0x53", payer: CHALLENGE_SPONSOR_ADDRESS, logs: [breezeLog] },
    BREEZE_POOL_ADDRESS,
  );
  assert.equal(wrongPayer.attributedQuotaLog, null);
  assert.equal(wrongPayer.nonSponsoredDirectWillPayCall, true);

  // Case 3: Genuine 0x53 tx with matching payer -> attributed
  const genuineBreeze = extractSponsoredQuotaLog(
    { type: "0x53", payer: BREEZE_POOL_ADDRESS, logs: [breezeLog] },
    BREEZE_POOL_ADDRESS,
  );
  assert.equal(genuineBreeze.isSponsored0x53, true);
  assert.equal(genuineBreeze.nonSponsoredDirectWillPayCall, false);
  assert.equal(genuineBreeze.attributedQuotaLog?.kind, "TenantQuotaReserved");
  assert.equal(genuineBreeze.attributedQuotaLog?.reservedWei, 500_000_000_000_000n);

  // Case 4: ChallengeSponsor QuotaReserved in numeric type 83 (0x53) -> attributed
  const challengeTopics = encodeEventTopics({
    abi: CHALLENGE_SPONSOR_ABI,
    eventName: "QuotaReserved",
    args: {
      sender: TEST_SENDER,
      nonce: 3n,
    },
  });
  const challengeData = encodeAbiParameters(
    parseAbiParameters("uint256, uint256"),
    [250_000_000_000_000n, 750_000_000_000_000n],
  );
  const challengeLog = {
    address: CHALLENGE_SPONSOR_ADDRESS,
    topics: challengeTopics as Hex[],
    data: challengeData,
    logIndex: "0x0" as Hex,
  };

  const genuineChallenge = extractSponsoredQuotaLog(
    { type: 83, payer: CHALLENGE_SPONSOR_ADDRESS, logs: [challengeLog] },
    CHALLENGE_SPONSOR_ADDRESS,
  );
  assert.equal(genuineChallenge.isSponsored0x53, true);
  assert.equal(genuineChallenge.nonSponsoredDirectWillPayCall, false);
  assert.equal(genuineChallenge.attributedQuotaLog?.kind, "QuotaReserved");
  assert.equal(genuineChallenge.attributedQuotaLog?.reservedWei, 250_000_000_000_000n);
});

test("BREEZE_DECISION_NAMES matches BreezePool.Decision enum verbatim", () => {
  assert.equal(BREEZE_DECISION_NAMES.length, 19);
  assert.equal(BREEZE_DECISION_NAMES[0], "Approved");
  assert.equal(BREEZE_DECISION_NAMES[12], "InvalidPayerData");
  assert.equal(BREEZE_DECISION_NAMES[17], "InsufficientBudget");
  assert.equal(BREEZE_DECISION_NAMES[18], "ZeroReservation");
});
