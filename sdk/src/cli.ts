// @ts-ignore Node built-in module types are unavailable in this package's TypeScript config.
import dns from "node:dns";
// @ts-ignore Node built-in module types are unavailable in this package's TypeScript config.
import net from "node:net";
import {
  createPublicClient,
  formatEther,
  formatGwei,
  http,
  isAddress,
  isHex,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import {
  attributeTransaction,
  formatAttributionMarkdown,
  type TransactionAttributionReport,
} from "./attribution.js";
import { pharosAtlanticTestnet, resolvePharosConfig } from "./constants.js";
import { inspectSponsorPool } from "./pool.js";
import { preflightCheck } from "./preflight.js";

declare const process: {
  argv: string[];
  exit(code?: number): never;
};

// Prefer IPv4 DNS and disable Happy Eyeballs so Node 24 fetch does not stall on unreachable IPv6 routes
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

interface ParsedArgs {
  command?: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  const [command, ...rest] = positionals;
  return { command, positionals: rest, flags };
}

function getStringFlag(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

function printUsage(): void {
  console.log(`breeze — Pharos 0x53 Preflight Guard, Diagnostics & Pool Monitor CLI

Usage:
  breeze inspect-sponsor <sponsorAddress> [--registry <addr>] [--rpc <url>] [--json]
  breeze preflight --sender <addr> --payer <addr> --to <addr> [--data <hex>] [--value <wei>]
                   [--payer-data <hex>] [--gas-limit <num>] [--max-fee <wei>] [--max-gas-cap <num>]
                   [--rpc <url>] [--json]
  breeze audit <txHash...> [--markdown] [--registry <addr>] [--rpc <url>] [--json]
`);
}

function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

async function runInspectSponsor(parsed: ParsedArgs): Promise<void> {
  const sponsor = parsed.positionals[0];
  if (!sponsor || !isAddress(sponsor, { strict: false })) {
    throw new Error("Usage: breeze inspect-sponsor <validSponsorAddress>");
  }

  const cfg = resolvePharosConfig({
    rpcUrl: getStringFlag(parsed.flags, "rpc"),
    sponsorRegistry: getStringFlag(parsed.flags, "registry") as
      | Address
      | undefined,
  });

  const client = createPublicClient({
    chain: pharosAtlanticTestnet,
    transport: http(cfg.rpcUrl),
  });

  const report = await inspectSponsorPool(
    client,
    sponsor as Address,
    cfg.sponsorRegistry,
  );

  if (parsed.flags.json) {
    console.log(JSON.stringify(report, jsonReplacer, 2));
    return;
  }

  console.log("=== Breeze Sponsor Pool Monitor ===");
  console.log(`Sponsor:            ${report.sponsor}`);
  console.log(
    `Registry:           ${report.registry} (paused=${report.registryPaused})`,
  );
  console.log(
    `Payer Type:         ${report.payerType} (${report.codeSizeBytes} bytes)`,
  );
  if (report.erc165.checked) {
    console.log(
      `ERC-165 Probes:     0x01ffc9a7=${report.erc165.supportsErc165} | 0xffffffff-reject=${report.erc165.rejectsInvalidId} | ISponsor(0x1e0cf379)=${report.erc165.supportsISponsor}`,
    );
  }
  console.log(
    `Locked Balance:     ${formatEther(report.lockedBalanceWei)} PHRS (${report.lockedBalanceWei} wei)`,
  );
  console.log(
    `Direct Balance:     ${formatEther(report.directBalanceWei)} PHRS (${report.directBalanceWei} wei)`,
  );
  console.log(
    `Pending Withdrawal: ${formatEther(report.pendingWithdrawalWei)} PHRS (unlockBlock=${report.withdrawalUnlockBlock})`,
  );
  console.log(
    `Max Gas Price Cap:  ${formatGwei(report.maxGasPriceWei)} gwei (${report.maxGasPriceWei} wei)`,
  );
  console.log(`Est. 200k-Gas Txs:  ${report.estimatedTxRunway ?? "N/A"}`);
  console.log(`Status:             ${report.healthy ? "HEALTHY" : "BLOCKED"}`);

  if (report.blockingReasons.length > 0) {
    console.log("\nBlocking Reasons:");
    for (const r of report.blockingReasons) console.log(`  [FAIL] ${r}`);
  }
  if (report.warnings.length > 0) {
    console.log("\nWarnings:");
    for (const w of report.warnings) console.log(`  [WARN] ${w}`);
  }
}

async function runPreflight(parsed: ParsedArgs): Promise<void> {
  const sender = getStringFlag(parsed.flags, "sender");
  const payer = getStringFlag(parsed.flags, "payer");
  const to = getStringFlag(parsed.flags, "to");

  if (!sender || !isAddress(sender, { strict: false })) {
    throw new Error("Missing or invalid --sender address");
  }
  if (!payer || !isAddress(payer, { strict: false })) {
    throw new Error("Missing or invalid --payer address");
  }
  if (!to || !isAddress(to, { strict: false })) {
    throw new Error("Missing or invalid --to address");
  }

  const rawData = getStringFlag(parsed.flags, "data") ?? "0x";
  if (!isHex(rawData)) throw new Error("Invalid --data hex");
  const rawPayerData = getStringFlag(parsed.flags, "payer-data") ?? "0x";
  if (!isHex(rawPayerData)) throw new Error("Invalid --payer-data hex");

  const cfg = resolvePharosConfig({
    rpcUrl: getStringFlag(parsed.flags, "rpc"),
    sponsorRegistry: getStringFlag(parsed.flags, "registry") as
      | Address
      | undefined,
  });

  const client = createPublicClient({
    chain: pharosAtlanticTestnet,
    transport: http(cfg.rpcUrl),
  });

  const report = await preflightCheck(client, {
    sender: sender as Address,
    payer: payer as Address,
    to: to as Address,
    data: rawData as Hex,
    value: getStringFlag(parsed.flags, "value")
      ? BigInt(getStringFlag(parsed.flags, "value")!)
      : 0n,
    payerData: rawPayerData as Hex,
    gasLimit: getStringFlag(parsed.flags, "gas-limit")
      ? BigInt(getStringFlag(parsed.flags, "gas-limit")!)
      : undefined,
    maxFeePerGas: getStringFlag(parsed.flags, "max-fee")
      ? BigInt(getStringFlag(parsed.flags, "max-fee")!)
      : undefined,
    maxGasCap: getStringFlag(parsed.flags, "max-gas-cap")
      ? BigInt(getStringFlag(parsed.flags, "max-gas-cap")!)
      : undefined,
    registryAddress: cfg.sponsorRegistry,
  });

  if (parsed.flags.json) {
    console.log(JSON.stringify(report, jsonReplacer, 2));
    return;
  }

  console.log("=== Breeze 0x53 Preflight Guard ===");
  console.log(
    `Verdict:          ${report.ok ? "PASS (Safe to Broadcast)" : "BLOCKED (Do Not Broadcast)"}`,
  );
  console.log(
    `Estimated Gas:    ${report.estimatedGas ?? "N/A"}${report.payerAwareEstimate ? " (payer-aware)" : ""}`,
  );
  console.log(`Recommended Gas:  ${report.recommendedGasLimit ?? "N/A"}`);
  if (report.gasRecommendationFormula) {
    console.log(`Gas Formula:      ${report.gasRecommendationFormula}`);
  }
  if (report.excessBudgetReservationWei > 0n) {
    console.log(
      `Excess Budget:    ${formatEther(report.excessBudgetReservationWei)} PHRS @ ${formatGwei(report.effectiveGasPrice)} gwei (${formatEther(report.excessMaxBudgetReservationWei)} PHRS @ ${formatGwei(report.maxFeePerGas)} gwei maxFee)`,
    );
  }
  console.log("\nChecks:");
  for (const c of report.checks) {
    console.log(`  [${c.status}] ${c.name}: ${c.summary}`);
  }
}

async function runAudit(parsed: ParsedArgs): Promise<void> {
  if (parsed.positionals.length === 0) {
    throw new Error(
      "Usage: breeze audit <txHash...> [--markdown] [--rpc <url>]",
    );
  }

  const cfg = resolvePharosConfig({
    rpcUrl: getStringFlag(parsed.flags, "rpc"),
    sponsorRegistry: getStringFlag(parsed.flags, "registry") as
      | Address
      | undefined,
  });

  const client = createPublicClient({
    chain: pharosAtlanticTestnet,
    transport: http(cfg.rpcUrl),
  });

  const reports: TransactionAttributionReport[] = [];
  for (const hash of parsed.positionals) {
    if (!isHex(hash) || hash.length !== 66) {
      throw new Error(`Invalid transaction hash: ${hash}`);
    }
    reports.push(
      await attributeTransaction(client, hash as Hash, cfg.sponsorRegistry),
    );
  }

  if (parsed.flags.json) {
    console.log(JSON.stringify(reports, jsonReplacer, 2));
    return;
  }

  if (parsed.flags.markdown) {
    console.log(formatAttributionMarkdown(reports, cfg.explorerUrl));
    return;
  }

  for (const r of reports) {
    console.log("=== Breeze Fee-Attribution Audit ===");
    console.log(`Tx Hash:          ${r.txHash}`);
    console.log(
      `Type / Status:    ${r.txType} / ${r.status} (block ${r.blockNumber})`,
    );
    console.log(`Classification:   ${r.classification}`);
    console.log(
      `Sender -> To:     ${r.sender} -> ${r.to ?? "(contract creation)"}`,
    );
    console.log(`Payer:            ${r.payer ?? "(none — sender paid)"}`);
    console.log(
      `Gas Fee:          ${formatEther(r.totalFeeWei)} PHRS (${r.gasUsed} gas @ ${formatGwei(r.effectiveGasPriceWei)} gwei)`,
    );
    console.log(
      `willPay Log[0]:   ${r.sponsorLogEmitted ? `yes (${r.sponsorLogAddress})` : "no"}`,
    );
    console.log(
      `Sender Δ:         ${r.senderBalanceDeltaWei !== null ? `${formatEther(r.senderBalanceDeltaWei)} PHRS` : "N/A (pruned)"}`,
    );
    console.log(
      `Sponsor Pool Δ:   ${r.sponsorPoolDeltaWei !== null ? `${formatEther(r.sponsorPoolDeltaWei)} PHRS` : "N/A (pruned)"}`,
    );
    for (const n of r.notes) console.log(`  • ${n}`);
    console.log("");
  }
}

async function main(): Promise<void> {
  const parsed = parseArgv(process.argv);
  switch (parsed.command) {
    case "inspect-sponsor":
      await runInspectSponsor(parsed);
      break;
    case "preflight":
      await runPreflight(parsed);
      break;
    case "audit":
      await runAudit(parsed);
      break;
    case "help":
    case "--help":
    case undefined:
      printUsage();
      break;
    default:
      console.error(`Unknown command: ${parsed.command}\n`);
      printUsage();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error("Error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
