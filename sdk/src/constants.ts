import { defineChain, type Address, type Chain, type Hex } from "viem";
import { BREEZE_POOL_ABI } from "./breezePoolAbi.js";

export { BREEZE_POOL_ABI };

export const PHAROS_ATLANTIC_CHAIN_ID = 688689;
export const PHAROS_ATLANTIC_RPC_URL = "https://atlantic.dplabs-internal.com";
export const PHAROS_ATLANTIC_EXPLORER_URL = "https://atlantic.pharosscan.xyz";

/** Pharos Atlantic Testnet chain definition (Chain ID 688689, native gas token PROS) */
export const pharosAtlanticTestnet: Chain = defineChain({
  id: PHAROS_ATLANTIC_CHAIN_ID,
  name: "Pharos Atlantic Testnet",
  nativeCurrency: {
    name: "Pharos",
    symbol: "PROS",
    decimals: 18,
  },
  rpcUrls: {
    default: {
      http: [PHAROS_ATLANTIC_RPC_URL],
    },
  },
  blockExplorers: {
    default: {
      name: "PharosScan",
      url: PHAROS_ATLANTIC_EXPLORER_URL,
    },
  },
  testnet: true,
});

/** Confirmed Pharos Atlantic Testnet (v0.19.0) native 0x53 contract addresses */
export const BREEZE_POOL_ADDRESS: Address =
  "0x0882Ee43feDD1B7f56A6AB548023c81AFa580164";
export const CHALLENGE_SPONSOR_ADDRESS: Address =
  "0xfa219F1493D5ee63cEbC266327E40F0A299D431B";
export const SPONSOR_REGISTRY_ADDRESS: Address =
  "0x6971878D08a820dCd2ac83a879752788aDE4F6C5";
export const TARGETED_SPONSOR_ADDRESS: Address =
  "0x78e4F60a08118F57b63f063bAC296cC38a4adA66";
export const FAUCET_SPONSOR_ADDRESS: Address =
  "0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356";
export const REFERENCE_APP_ADDRESS: Address =
  "0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983";

/** ERC-165 & ISponsor interface IDs from Pharos sponsored_transaction.md */
export const ERC165_INTERFACE_ID: Hex = "0x01ffc9a7";
export const ERC165_INVALID_ID: Hex = "0xffffffff";
export const ISPONSOR_INTERFACE_ID: Hex = "0x1e0cf379";

/** Verbatim BreezePool.Decision enum order from contracts/src/BreezePool.sol */
export const BREEZE_DECISION_NAMES = [
  "Approved",
  "GlobalPaused",
  "TenantNotFound",
  "TenantPaused",
  "WrongChain",
  "SenderMismatch",
  "NotSingleCall",
  "WrongTarget",
  "NonZeroValue",
  "WrongSelector",
  "GasLimitTooHigh",
  "GasPriceTooHigh",
  "InvalidPayerData",
  "VoucherDisabled",
  "WrongEpoch",
  "VoucherUsed",
  "InvalidSignature",
  "InsufficientBudget",
  "ZeroReservation",
] as const;

export type BreezeDecisionName = (typeof BREEZE_DECISION_NAMES)[number];

/** Verbatim ChallengeSponsor.Decision enum order from official starter kit */
export const CHALLENGE_DECISION_NAMES = [
  "Approved",
  "Paused",
  "WrongChain",
  "SenderMismatch",
  "NotSingleCall",
  "WrongTarget",
  "NonZeroValue",
  "WrongSelector",
  "GasLimitTooHigh",
  "InsufficientBudget",
] as const;

export type ChallengeDecisionName = (typeof CHALLENGE_DECISION_NAMES)[number];

export interface PharosAddressOverrides {
  rpcUrl?: string;
  explorerUrl?: string;
  breezePool?: Address;
  challengeSponsor?: Address;
  sponsorRegistry?: Address;
  targetedSponsor?: Address;
  faucetSponsor?: Address;
  referenceApp?: Address;
}

export interface ResolvedPharosConfig {
  rpcUrl: string;
  explorerUrl: string;
  breezePool: Address;
  challengeSponsor: Address;
  sponsorRegistry: Address;
  targetedSponsor: Address;
  faucetSponsor: Address;
  referenceApp: Address;
}

function readEnv(key: string): string | undefined {
  const env = (
    globalThis as typeof globalThis & {
      process?: { env?: Record<string, string | undefined> };
    }
  ).process?.env;
  if (!env) return undefined;
  const val = env[key]?.trim();
  return val || undefined;
}

/** Resolve Pharos Atlantic addresses and endpoints with explicit overrides -> env vars -> confirmed defaults. */
export function resolvePharosConfig(
  overrides: PharosAddressOverrides = {},
): ResolvedPharosConfig {
  return {
    rpcUrl:
      overrides.rpcUrl ??
      readEnv("PHAROS_RPC_URL") ??
      readEnv("PHAROS_NETWORK_RPC") ??
      PHAROS_ATLANTIC_RPC_URL,
    explorerUrl:
      overrides.explorerUrl ??
      readEnv("PHAROS_EXPLORER_URL") ??
      PHAROS_ATLANTIC_EXPLORER_URL,
    breezePool: (overrides.breezePool ??
      readEnv("BREEZE_POOL_ADDRESS") ??
      BREEZE_POOL_ADDRESS) as Address,
    challengeSponsor: (overrides.challengeSponsor ??
      readEnv("CHALLENGE_SPONSOR_ADDRESS") ??
      CHALLENGE_SPONSOR_ADDRESS) as Address,
    sponsorRegistry: (overrides.sponsorRegistry ??
      readEnv("SPONSOR_REGISTRY_ADDRESS") ??
      SPONSOR_REGISTRY_ADDRESS) as Address,
    targetedSponsor: (overrides.targetedSponsor ??
      readEnv("TARGETED_SPONSOR_ADDRESS") ??
      TARGETED_SPONSOR_ADDRESS) as Address,
    faucetSponsor: (overrides.faucetSponsor ??
      readEnv("FAUCET_SPONSOR_ADDRESS") ??
      FAUCET_SPONSOR_ADDRESS) as Address,
    referenceApp: (overrides.referenceApp ??
      readEnv("REFERENCE_APP_ADDRESS") ??
      REFERENCE_APP_ADDRESS) as Address,
  };
}

/** Confirmed SponsorRegistry ABI (0x6971878D08a820dCd2ac83a879752788aDE4F6C5) */
export const SPONSOR_REGISTRY_ABI = [
  {
    type: "function",
    name: "lockedBalanceOf",
    inputs: [{ name: "sponsor", type: "address", internalType: "address" }],
    outputs: [{ name: "", type: "uint256", internalType: "uint256" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "withdrawalOf",
    inputs: [{ name: "sponsor", type: "address", internalType: "address" }],
    outputs: [
      { name: "amount", type: "uint256", internalType: "uint256" },
      { name: "unlockBlock", type: "uint256", internalType: "uint256" },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "maxGasPriceOf",
    inputs: [{ name: "sponsor", type: "address", internalType: "address" }],
    outputs: [{ name: "", type: "uint256", internalType: "uint256" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "paused",
    inputs: [],
    outputs: [{ name: "", type: "bool", internalType: "bool" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "cfg",
    inputs: [],
    outputs: [{ name: "", type: "address", internalType: "address" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "lock",
    inputs: [],
    outputs: [],
    stateMutability: "payable",
  },
  {
    type: "function",
    name: "lockFor",
    inputs: [{ name: "sponsor", type: "address", internalType: "address" }],
    outputs: [],
    stateMutability: "payable",
  },
  {
    type: "function",
    name: "setMaxGasPrice",
    inputs: [{ name: "maxGasPrice", type: "uint256", internalType: "uint256" }],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "withdraw",
    inputs: [{ name: "amount", type: "uint256", internalType: "uint256" }],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "claim",
    inputs: [],
    outputs: [],
    stateMutability: "nonpayable",
  },
] as const;

/** Standard ERC-165 ABI */
export const IERC165_ABI = [
  {
    type: "function",
    name: "supportsInterface",
    inputs: [{ name: "interfaceId", type: "bytes4", internalType: "bytes4" }],
    outputs: [{ name: "", type: "bool", internalType: "bool" }],
    stateMutability: "view",
  },
] as const;

/** Official 8-field PaymentContext + Call ABI for ISponsor.willPay (selector 0x1e0cf379) */
export const ISPONSOR_ABI = [
  {
    type: "function",
    name: "willPay",
    inputs: [
      {
        name: "ctx",
        type: "tuple",
        internalType: "struct PaymentContext",
        components: [
          { name: "chainId", type: "uint256", internalType: "uint256" },
          { name: "sender", type: "address", internalType: "address" },
          { name: "nonce", type: "uint64", internalType: "uint64" },
          { name: "gasLimit", type: "uint64", internalType: "uint64" },
          { name: "maxFeePerGas", type: "uint256", internalType: "uint256" },
          {
            name: "maxPriorityFeePerGas",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "calls",
            type: "tuple[]",
            internalType: "struct Call[]",
            components: [
              { name: "to", type: "address", internalType: "address" },
              { name: "value", type: "uint256", internalType: "uint256" },
              { name: "data", type: "bytes", internalType: "bytes" },
            ],
          },
          { name: "payerData", type: "bytes", internalType: "bytes" },
        ],
      },
    ],
    outputs: [{ name: "willing", type: "bool", internalType: "bool" }],
    stateMutability: "nonpayable",
  },
] as const;

/** Confirmed ChallengeSponsor ABI (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) */
export const CHALLENGE_SPONSOR_ABI = [
  {
    type: "function",
    name: "remainingBudgetWei",
    inputs: [{ name: "account", type: "address", internalType: "address" }],
    outputs: [{ name: "", type: "uint256", internalType: "uint256" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "paused",
    inputs: [],
    outputs: [{ name: "", type: "bool", internalType: "bool" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "allowedTarget",
    inputs: [],
    outputs: [{ name: "", type: "address", internalType: "address" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "allowedSelector",
    inputs: [],
    outputs: [{ name: "", type: "bytes4", internalType: "bytes4" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "maxGasLimit",
    inputs: [],
    outputs: [{ name: "", type: "uint64", internalType: "uint64" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "checkPayment",
    inputs: [
      {
        name: "ctx",
        type: "tuple",
        internalType: "struct ISponsor.PaymentContext",
        components: [
          { name: "chainId", type: "uint256", internalType: "uint256" },
          { name: "sender", type: "address", internalType: "address" },
          { name: "nonce", type: "uint64", internalType: "uint64" },
          { name: "gasLimit", type: "uint64", internalType: "uint64" },
          { name: "maxFeePerGas", type: "uint256", internalType: "uint256" },
          {
            name: "effectivePriorityFeePerGas",
            type: "uint256",
            internalType: "uint256",
          },
          {
            name: "calls",
            type: "tuple[]",
            internalType: "struct ISponsor.Call[]",
            components: [
              { name: "to", type: "address", internalType: "address" },
              { name: "value", type: "uint256", internalType: "uint256" },
              { name: "data", type: "bytes", internalType: "bytes" },
            ],
          },
          { name: "payerData", type: "bytes", internalType: "bytes" },
        ],
      },
    ],
    outputs: [
      { name: "decision", type: "uint8", internalType: "enum ChallengeSponsor.Decision" },
      { name: "reserveWei", type: "uint256", internalType: "uint256" },
      { name: "remainingWei", type: "uint256", internalType: "uint256" },
    ],
    stateMutability: "view",
  },
  {
    type: "event",
    name: "QuotaReserved",
    inputs: [
      { name: "sender", type: "address", indexed: true, internalType: "address" },
      { name: "nonce", type: "uint64", indexed: true, internalType: "uint64" },
      { name: "reservedWei", type: "uint256", indexed: false, internalType: "uint256" },
      { name: "remainingWei", type: "uint256", indexed: false, internalType: "uint256" },
    ],
    anonymous: false,
  },
] as const;

/** Confirmed TargetedSponsor ABI (0x78e4F60a08118F57b63f063bAC296cC38a4adA66) */
export const TARGETED_SPONSOR_ABI = [
  ...ISPONSOR_ABI,
  {
    type: "function",
    name: "sponsoredTarget",
    inputs: [{ name: "target", type: "address", internalType: "address" }],
    outputs: [{ name: "", type: "address", internalType: "address" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "registry",
    inputs: [],
    outputs: [{ name: "", type: "address", internalType: "address" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "lockedBalance",
    inputs: [],
    outputs: [{ name: "", type: "uint256", internalType: "uint256" }],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "owner",
    inputs: [],
    outputs: [{ name: "", type: "address", internalType: "address" }],
    stateMutability: "view",
  },
] as const;

/** Confirmed Reference App ABI (0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983) */
export const REFERENCE_APP_ABI = [
  {
    type: "function",
    name: "ping",
    inputs: [],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "run",
    inputs: [{ name: "input", type: "uint256", internalType: "uint256" }],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "error",
    name: "ZeroInput",
    inputs: [],
  },
] as const;
