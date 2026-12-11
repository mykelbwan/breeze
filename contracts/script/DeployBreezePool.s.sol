// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {Script, console2} from "forge-std/Script.sol";
import {BreezePool} from "../src/BreezePool.sol";

/// @notice Deploys BreezePool (paused = true), configures the SponsorRegistry maxGasPrice cap,
///         and sets the protected vault water-level floor (`vaultFloorWei`).
/// @dev Defaults to Pharos Atlantic Testnet SponsorRegistry, 10 gwei cap, and 200 PROS floor.
///      Note: Pharos Atlantic RPC requires `--fork-state-by-number` for Foundry fork simulation.
///      Run dry-run:
///        forge script script/DeployBreezePool.s.sol --rpc-url https://atlantic.dplabs-internal.com --fork-state-by-number
///      Broadcast:
///        OPERATOR_ADDRESS=0x... forge script script/DeployBreezePool.s.sol --rpc-url "$PHAROS_RPC_URL" --private-key "$PRIVATE_KEY" --fork-state-by-number --broadcast
contract DeployBreezePool is Script {
    address internal constant DEFAULT_SPONSOR_REGISTRY = 0x6971878D08a820dCd2ac83a879752788aDE4F6C5;
    uint256 internal constant DEFAULT_MAX_GAS_PRICE_WEI = 10_000_000_000; // 10 gwei
    uint256 internal constant DEFAULT_VAULT_FLOOR_WEI = 200 ether; // 200 PROS floor for 10 gwei cap

    function run() external returns (BreezePool pool) {
        address registry = vm.envOr("SPONSOR_REGISTRY", DEFAULT_SPONSOR_REGISTRY);
        uint256 maxGasPriceWei = vm.envOr("VAULT_MAX_GAS_PRICE_WEI", DEFAULT_MAX_GAS_PRICE_WEI);
        uint256 vaultFloorWei = vm.envOr("VAULT_FLOOR_WEI", DEFAULT_VAULT_FLOOR_WEI);

        address operator = vm.envOr("OPERATOR_ADDRESS", address(0));
        bool usedFallbackOperator = operator == address(0);
        if (usedFallbackOperator) {
            operator = msg.sender;
        }

        vm.startBroadcast();

        pool = new BreezePool(registry, operator);
        pool.setVaultMaxGasPrice(maxGasPriceWei);
        pool.setVaultFloor(vaultFloorWei);

        vm.stopBroadcast();

        if (usedFallbackOperator) {
            console2.log("WARNING: OPERATOR_ADDRESS not set; falling back to script msg.sender:", operator);
            console2.log("WARNING: Set OPERATOR_ADDRESS explicitly before broadcasting (otherwise Foundry DEFAULT_SENDER may be used).");
        }

        console2.log("=== BreezePool Deployment ===");
        console2.log("BreezePool:     ", address(pool));
        console2.log("Owner:          ", pool.owner());
        console2.log("Operator:       ", pool.operator());
        console2.log("Registry:       ", address(pool.registry()));
        console2.log("MaxGasPriceWei: ", maxGasPriceWei);
        console2.log("VaultFloorWei:  ", pool.vaultFloorWei());
        console2.log("Paused:         ", pool.paused());
    }
}
