import "dotenv/config";
import dns from "node:dns";
import net from "node:net";
import {
  attributeTransaction,
  FAUCET_SPONSOR_ADDRESS,
  formatAttributionMarkdown,
  inspectSponsorPool,
  PHAROS_ATLANTIC_CHAIN_ID,
  PHAROS_ATLANTIC_EXPLORER_URL,
  PHAROS_ATLANTIC_RPC_URL,
  pharosAtlanticTestnet,
  preflightCheck,
  REFERENCE_APP_ABI,
  REFERENCE_APP_ADDRESS,
  signAndEncodeSponsoredTx,
  SPONSOR_REGISTRY_ADDRESS,
  type TransactionAttributionReport,
} from "@breeze/sdk";
import {
  createPublicClient,
  encodeFunctionData,
  formatEther,
  formatGwei,
  getAddress,
  http,
  isAddress,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

// Prefer IPv4 DNS and disable Happy Eyeballs so Node 24 connects cleanly to Pharos RPC
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

const FAUCET_ALLOWANCE_ABI = [
  {
    type: "function",
    name: "allowanceOf",
    inputs: [{ name: "user", type: "address", internalType: "address" }],
    outputs: [{ name: "", type: "uint256", internalType: "uint256" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "currentPeriod",
    inputs: [],
    outputs: [{ name: "", type: "uint32", internalType: "uint32" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "periodSeconds",
    inputs: [],
    outputs: [{ name: "", type: "uint32", internalType: "uint32" }],
    stateMutability: "view",
  },
] as const;

function normalizePrivateKey(raw: string): Hex {
  const trimmed = raw.trim();
  const prefixed = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(prefixed)) {
    throw new Error("Invalid private key format: expected 32-byte hex string");
  }
  return prefixed as Hex;
}

function readAddressEnv(name: string, fallback: Address): Address {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!isAddress(raw, { strict: false })) {
    throw new Error(`Invalid EVM address in ${name}: ${raw}`);
  }
  return getAddress(raw.toLowerCase());
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const broadcastMode = args.has("--broadcast");
  const mode = broadcastMode ? "BROADCAST" : "DRY-RUN";

  const rpcUrl =
    process.env.PHAROS_RPC_URL?.trim() ||
    process.env.PHAROS_NETWORK_RPC?.trim() ||
    PHAROS_ATLANTIC_RPC_URL;

  const rawKey =
    process.env.PRIVATE_KEY?.trim() || process.env.WARMUP_PRIVATE_KEY?.trim();
  if (!rawKey) {
    throw new Error(
      "Missing wallet key: set PRIVATE_KEY (or WARMUP_PRIVATE_KEY) in scripts/.env",
    );
  }
  const privateKey = normalizePrivateKey(rawKey);
  const wallet = privateKeyToAccount(privateKey);

  const registryAddress = readAddressEnv(
    "SPONSOR_REGISTRY_ADDRESS",
    SPONSOR_REGISTRY_ADDRESS,
  );
  const faucetSponsor = readAddressEnv(
    "FAUCET_SPONSOR_ADDRESS",
    FAUCET_SPONSOR_ADDRESS,
  );
  const referenceApp = readAddressEnv(
    "REFERENCE_APP_ADDRESS",
    REFERENCE_APP_ADDRESS,
  );

  const publicClient = createPublicClient({
    chain: pharosAtlanticTestnet,
    transport: http(rpcUrl),
  });

  console.log(`=== Project Breeze — Step 1 FaucetSponsor Warmup (${mode}) ===`);
  console.log(`RPC:            ${rpcUrl}`);
  console.log(`Wallet:         ${wallet.address}`);
  console.log(`FaucetSponsor:  ${faucetSponsor}`);
  console.log(`ReferenceApp:   ${referenceApp}`);
  console.log("");

  // ---------------------------------------------------------------------------
  // Step A — Activation Check & FaucetSponsor Allowance
  // ---------------------------------------------------------------------------
  console.log("[Step A] Wallet Activation & FaucetSponsor Readiness Check...");
  const [
    balanceWei,
    nonceNum,
    pool,
    allowanceWei,
    currentPeriod,
    periodSeconds,
  ] = await Promise.all([
    publicClient.getBalance({ address: wallet.address }),
    publicClient.getTransactionCount({ address: wallet.address }),
    inspectSponsorPool(publicClient, faucetSponsor, registryAddress),
    publicClient.readContract({
      address: faucetSponsor,
      abi: FAUCET_ALLOWANCE_ABI,
      functionName: "allowanceOf",
      args: [wallet.address],
    }),
    publicClient.readContract({
      address: faucetSponsor,
      abi: FAUCET_ALLOWANCE_ABI,
      functionName: "currentPeriod",
    }),
    publicClient.readContract({
      address: faucetSponsor,
      abi: FAUCET_ALLOWANCE_ABI,
      functionName: "periodSeconds",
    }),
  ]);

  let nonce = BigInt(nonceNum);
  const isActivated = balanceWei > 0n || nonce > 0n;

  console.log(
    `  Balance:           ${formatEther(balanceWei)} PHRS (${balanceWei} wei)`,
  );
  console.log(`  Nonce:             ${nonce}`);
  console.log(
    `  Activated:         ${isActivated ? "YES (on-chain state active)" : "NO (unactivated)"}`,
  );
  console.log(
    `  Faucet Allowance:  ${formatEther(allowanceWei)} PHRS remaining (UTC day ${currentPeriod}, period=${periodSeconds}s)`,
  );
  console.log(
    `  Sponsor Pool:      ${formatEther(pool.lockedBalanceWei)} PHRS locked, maxGasPrice=${formatGwei(pool.maxGasPriceWei)} gwei`,
  );

  if (!isActivated) {
    console.log("");
    console.log(
      "  [ACTION REQUIRED] Address is not yet activated on Pharos Atlantic Testnet.",
    );
    console.log(
      `  Fund ${wallet.address} with a small amount of testnet PHRS (e.g., via the Pharos Atlantic Faucet or a self-transfer) so balance > 0 or nonce > 0 before running --broadcast.`,
    );
  }
  console.log("");

  const maxFeePerGas =
    pool.maxGasPriceWei > 0n ? pool.maxGasPriceWei : 20_000_000_000n;
  const pingCalldata = encodeFunctionData({
    abi: REFERENCE_APP_ABI,
    functionName: "ping",
  });

  // ---------------------------------------------------------------------------
  // Step B — Valid FaucetSponsor 0x53 Transaction
  // ---------------------------------------------------------------------------
  console.log(
    "[Step B] Valid FaucetSponsor 0x53 Transaction (ReferenceApp.ping())...",
  );
  const validPreflight = await preflightCheck(publicClient, {
    sender: wallet.address,
    payer: faucetSponsor,
    to: referenceApp,
    data: pingCalldata,
    nonce,
    maxFeePerGas,
    registryAddress,
  });

  for (const c of validPreflight.checks) {
    console.log(`  [${c.status}] ${c.name}: ${c.summary}`);
  }

  const validGasLimit = validPreflight.recommendedGasLimit ?? 65_000n;
  const validEncoded = await signAndEncodeSponsoredTx(privateKey, {
    chainId: BigInt(PHAROS_ATLANTIC_CHAIN_ID),
    nonce,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas,
    gasLimit: validGasLimit,
    to: referenceApp,
    value: 0n,
    data: pingCalldata,
    payer: faucetSponsor,
    payerData: "0x",
  });

  console.log(
    `  Encoded 0x53 Tx Hash: ${validEncoded.txHash} (gasLimit=${validGasLimit})`,
  );

  let validAttribution: TransactionAttributionReport | null = null;
  let validOutcome = `Dry-run PASS (0x53 encoded, gasLimit=${validGasLimit})`;

  if (broadcastMode) {
    const hash = (await publicClient.request({
      method: "eth_sendRawTransaction",
      params: [validEncoded.rawTx],
    })) as Hash;
    console.log(`  Broadcasted Tx Hash:  ${hash}`);
    await publicClient.waitForTransactionReceipt({ hash });
    nonce += 1n;
    validAttribution = await attributeTransaction(
      publicClient,
      hash,
      registryAddress,
    );
    validOutcome = `${validAttribution.classification} (block ${validAttribution.blockNumber})`;
    console.log(
      `  Explorer:             ${PHAROS_ATLANTIC_EXPLORER_URL}/tx/${hash}`,
    );
  }
  console.log("");

  // ---------------------------------------------------------------------------
  // Step C — Intentionally Rejected FaucetSponsor Request
  // ---------------------------------------------------------------------------
  // Exceed FaucetSponsor's 0.01 PHRS daily budget (billed at block.basefee = 1 gwei):
  // gasLimit=15,000,000 * 1 gwei = 0.015 PHRS > 0.01 PHRS daily allowance -> willPay() returns false
  const rejectedGasLimit = 15_000_000n;
  console.log(
    `[Step C] Intentionally Rejected Request (gasLimit=${rejectedGasLimit} @ 1 gwei basefee = 0.015 PHRS > 0.01 PHRS daily cap)...`,
  );

  const rejectedPreflight = await preflightCheck(publicClient, {
    sender: wallet.address,
    payer: faucetSponsor,
    to: referenceApp,
    data: pingCalldata,
    nonce,
    gasLimit: rejectedGasLimit,
    maxFeePerGas,
    registryAddress,
  });

  for (const c of rejectedPreflight.checks) {
    console.log(`  [${c.status}] ${c.name}: ${c.summary}`);
  }

  const rejectedEncoded = await signAndEncodeSponsoredTx(privateKey, {
    chainId: BigInt(PHAROS_ATLANTIC_CHAIN_ID),
    nonce,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas,
    gasLimit: rejectedGasLimit,
    to: referenceApp,
    value: 0n,
    data: pingCalldata,
    payer: faucetSponsor,
    payerData: "0x",
  });

  console.log(
    `  Encoded 0x53 Tx Hash: ${rejectedEncoded.txHash} (gasLimit=${rejectedGasLimit})`,
  );

  let rejectedOutcome = `Dry-run BLOCKED (${rejectedPreflight.blockingReasons[0] ?? "willPay == false"})`;
  let rejectedSenderDelta = "0 PHRS (not broadcast)";
  let rejectedSponsorDelta = "0 PHRS (not broadcast)";
  let rejectedAttribution: TransactionAttributionReport | null = null;

  if (broadcastMode) {
    const preSenderBal = await publicClient.getBalance({
      address: wallet.address,
    });
    const prePool = await inspectSponsorPool(
      publicClient,
      faucetSponsor,
      registryAddress,
    );
    try {
      const hash = (await publicClient.request({
        method: "eth_sendRawTransaction",
        params: [rejectedEncoded.rawTx],
      })) as Hash;
      await publicClient.waitForTransactionReceipt({ hash });
      rejectedAttribution = await attributeTransaction(
        publicClient,
        hash,
        registryAddress,
      );
      rejectedOutcome = `Included: ${rejectedAttribution.classification} (${hash})`;
      rejectedSenderDelta =
        rejectedAttribution.senderBalanceDeltaWei !== null
          ? `${formatEther(rejectedAttribution.senderBalanceDeltaWei)} PHRS`
          : "N/A";
      rejectedSponsorDelta =
        rejectedAttribution.sponsorPoolDeltaWei !== null
          ? `${formatEther(rejectedAttribution.sponsorPoolDeltaWei)} PHRS`
          : "N/A";
    } catch (err) {
      const msg =
        err instanceof Error ? err.message.split("\n")[0] : String(err);
      const postSenderBal = await publicClient.getBalance({
        address: wallet.address,
      });
      const postPool = await inspectSponsorPool(
        publicClient,
        faucetSponsor,
        registryAddress,
      );
      rejectedOutcome = `RPC Rejected: ${msg}`;
      rejectedSenderDelta = `${formatEther(postSenderBal - preSenderBal)} PHRS`;
      rejectedSponsorDelta = `${formatEther(postPool.lockedBalanceWei - prePool.lockedBalanceWei)} PHRS`;
      console.log(`  Exact RPC Rejection:  ${msg}`);
    }
  }
  console.log("");

  // ---------------------------------------------------------------------------
  // Step D — Side-by-Side Comparison Summary
  // ---------------------------------------------------------------------------
  const validSenderDelta =
    validAttribution?.senderBalanceDeltaWei !== undefined &&
    validAttribution?.senderBalanceDeltaWei !== null
      ? `\`${formatEther(validAttribution.senderBalanceDeltaWei)} PHRS\``
      : "`0 PHRS` (dry-run)";
  const validSponsorDelta =
    validAttribution?.sponsorPoolDeltaWei !== undefined &&
    validAttribution?.sponsorPoolDeltaWei !== null
      ? `\`${formatEther(validAttribution.sponsorPoolDeltaWei)} PHRS\``
      : "`N/A` (dry-run)";

  console.log("=== Step D — Warmup Comparison Summary ===\n");
  console.log(
    "| Request | Preflight Verdict | Outcome / Receipt | Sender Δ | Sponsor Pool Δ |",
  );
  console.log("| --- | --- | --- | --- | --- |");
  console.log(
    `| **Valid 0x53 (\`ping()\`, lean gas=${validGasLimit})** | \`${validPreflight.ok ? "PASS" : "BLOCKED"}\` | ${validOutcome} | ${validSenderDelta} | ${validSponsorDelta} |`,
  );
  console.log(
    `| **Rejected 0x53 (\`gasLimit=15,000,000\` > 0.01 PHRS cap)** | \`${rejectedPreflight.ok ? "PASS" : "BLOCKED"}\` | ${rejectedOutcome} | \`${rejectedSenderDelta}\` | \`${rejectedSponsorDelta}\` |`,
  );

  const liveAttributions = [validAttribution, rejectedAttribution].filter(
    (x): x is TransactionAttributionReport => x !== null,
  );
  if (liveAttributions.length > 0) {
    console.log("\n=== Confirmed Receipt Attribution Table ===\n");
    console.log(
      formatAttributionMarkdown(liveAttributions, PHAROS_ATLANTIC_EXPLORER_URL),
    );
  }
}

main().catch((err) => {
  console.error("\nWarmup failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
