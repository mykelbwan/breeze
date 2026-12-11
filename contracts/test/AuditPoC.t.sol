// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {Test, console2} from "forge-std/Test.sol";
import {ISponsor, ISponsorRegistry} from "../src/ISponsor.sol";
import {BreezePool} from "../src/BreezePool.sol";

/// @notice Registry mock modeling (a) block-level gas settlement debiting the vault,
///         (b) the water-level floor W, and (c) the "no sponsorship while exit pending" rule
///         from docs/pharos-sponsored-tx-quickstart.md.
contract AuditRegistry is ISponsorRegistry {
    uint256 public constant WITHDRAW_DELAY_BLOCKS = 10;
    uint256 public waterLevel; // W = M * G * P

    mapping(address => uint256) private _locked;
    mapping(address => uint256) private _maxGasPrice;
    mapping(address => uint256) private _withdrawAmount;
    mapping(address => uint256) private _withdrawReadyBlock;

    function setWaterLevel(uint256 w) external {
        waterLevel = w;
    }

    /// @dev Simulates the protocol charging `gas_used * effective_gas_price` to the vault.
    function settle(address sponsor, uint256 amountWei) external {
        _locked[sponsor] -= amountWei;
    }

    /// @dev Mirrors the protocol gate: pending exit == 0 && lock_balance >= W.
    function canSponsor(address sponsor) external view returns (bool) {
        return _withdrawAmount[sponsor] == 0 && _locked[sponsor] >= waterLevel;
    }

    function lock() external payable {
        _locked[msg.sender] += msg.value;
    }

    function lockFor(address sponsor) external payable {
        _locked[sponsor] += msg.value;
    }

    function lockedBalanceOf(address sponsor) external view returns (uint256) {
        return _locked[sponsor];
    }

    function setMaxGasPrice(uint256 maxGasPrice) external {
        _maxGasPrice[msg.sender] = maxGasPrice;
    }

    function maxGasPriceOf(address sponsor) external view returns (uint256) {
        return _maxGasPrice[sponsor];
    }

    function withdraw(uint256 amount) external {
        require(amount > 0 && amount == _locked[msg.sender], "must withdraw full balance");
        _locked[msg.sender] = 0;
        _withdrawAmount[msg.sender] = amount;
        _withdrawReadyBlock[msg.sender] = block.number + WITHDRAW_DELAY_BLOCKS;
    }

    function claim() external {
        uint256 amount = _withdrawAmount[msg.sender];
        require(amount > 0, "no pending withdrawal");
        require(block.number >= _withdrawReadyBlock[msg.sender], "delay not elapsed");
        _withdrawAmount[msg.sender] = 0;
        _withdrawReadyBlock[msg.sender] = 0;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "claim transfer failed");
    }

    function withdrawalOf(address sponsor) external view returns (uint256 amount, uint256 readyBlock) {
        return (_withdrawAmount[sponsor], _withdrawReadyBlock[sponsor]);
    }

    function getWithdrawDelayBlocks() external pure returns (uint256) {
        return WITHDRAW_DELAY_BLOCKS;
    }
}

contract AuditPoCTest is Test {
    bytes32 private constant TENANT_A = keccak256("tenant-a");
    bytes32 private constant TENANT_B = keccak256("tenant-b");

    address private constant TARGET_APP = address(0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983);
    bytes4 private constant SEL_RUN = bytes4(keccak256("run(uint256)"));

    uint64 private constant BIG_GAS = 1_000_000_000;
    uint256 private constant FEE_CAP = 10 gwei;

    AuditRegistry private registry;
    BreezePool private pool;

    address private adminA = makeAddr("adminA");
    address private adminB = makeAddr("adminB");
    address private keeper = makeAddr("keeper");
    address private treasury = makeAddr("treasury");

    uint256 private signerAPk = 0xA11CE;
    address private signerA;
    uint256 private signerBPk = 0xB0B;
    address private signerB;

    address private accountA = address(0x1000000000000000000000000000000000000001); // bucket 1 (mod 16)
    address private accountB = address(0x2000000000000000000000000000000000000002); // bucket 2 (mod 16)

    function setUp() public {
        signerA = vm.addr(signerAPk);
        signerB = vm.addr(signerBPk);
        registry = new AuditRegistry();
        pool = new BreezePool(address(registry), makeAddr("operator"));
        vm.deal(address(this), 1_000 ether);
        vm.deal(adminA, 100 ether);
        vm.deal(adminB, 100 ether);

        pool.setVaultMaxGasPrice(FEE_CAP);
        pool.createTenant(TENANT_A, adminA, 16, BIG_GAS, FEE_CAP, signerA);
        pool.createTenant(TENANT_B, adminB, 16, BIG_GAS, FEE_CAP, signerB);

        vm.prank(adminA);
        pool.setAllowedTargetSelector(TENANT_A, TARGET_APP, SEL_RUN, true);
        vm.prank(adminB);
        pool.setAllowedTargetSelector(TENANT_B, TARGET_APP, SEL_RUN, true);
    }

    receive() external payable {}

    // ------------------------------------------------------------------ helpers

    function _ctx(address sender, uint64 nonce, uint64 gasLimit, uint256 fee, bytes memory payerData)
        internal
        view
        returns (ISponsor.PaymentContext memory ctx)
    {
        ISponsor.Call[] memory calls = new ISponsor.Call[](1);
        calls[0] = ISponsor.Call({to: TARGET_APP, value: 0, data: abi.encodeWithSelector(SEL_RUN, uint256(1))});
        ctx = ISponsor.PaymentContext({
            chainId: block.chainid,
            sender: sender,
            nonce: nonce,
            gasLimit: gasLimit,
            maxFeePerGas: fee,
            effectivePriorityFeePerGas: 1 gwei,
            calls: calls,
            payerData: payerData
        });
    }

    function _mode0(bytes32 tenantId) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(0x00), tenantId);
    }

    function _mode1(
        uint256 pk,
        bytes32 tenantId,
        address sender,
        uint64 maxGas,
        uint128 maxFee,
        uint64 epoch,
        bytes32 salt
    ) internal view returns (bytes memory pd, bytes32 digest) {
        digest = pool.voucherDigest(tenantId, sender, TARGET_APP, SEL_RUN, maxGas, maxFee, epoch, salt);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        pd = abi.encodePacked(uint8(0x01), tenantId, epoch, maxGas, maxFee, salt, r, s, v);
    }

    function _sponsor(address sender, uint64 nonce, uint64 gasLimit, uint256 fee, bytes memory pd, uint256 actualWei)
        internal
    {
        vm.prank(sender);
        assertTrue(pool.willPay(_ctx(sender, nonce, gasLimit, fee, pd)), "willPay should approve");
        registry.settle(address(pool), actualWei);
    }

    // ======================================================================
    // H1 Regression - Protected vaultFloorWei prevents breaching water level
    // ======================================================================
    function test_H1_FloorProtectedAcrossConfigureUnpauseCreditAndGasPrice() public {
        registry.setWaterLevel(10 ether);

        // Allowed to configure vaultFloorWei while paused even before funding (locked = 0 < 10 ether).
        assertTrue(pool.paused());
        pool.setVaultFloor(10 ether);
        assertEq(pool.vaultFloorWei(), 10 ether);

        // Unpausing before meeting the floor reverts.
        vm.expectRevert(BreezePool.InsufficientVaultBalance.selector);
        pool.setPaused(false);

        // Owner locks exactly the floor W (10 ether), then unpauses.
        pool.fundAndLock{value: 10 ether}();
        pool.setPaused(false);

        // Tenant B deposits its own 5 ether -> locked = 15 ether, outstanding = 5 ether, headroom = 0.
        vm.prank(adminB);
        pool.fundTenant{value: 5 ether}(TENANT_B);
        vm.prank(adminB);
        pool.allocateSenderBudget(TENANT_B, accountB, 5 ether);

        // Owner CANNOT credit tenant A out of the protected floor.
        vm.expectRevert(BreezePool.InsufficientVaultBalance.selector);
        pool.creditTenantFromVault(TENANT_A, 1 wei);

        // Raising vaultFloorWei while unpaused beyond headroom reverts.
        vm.expectRevert(BreezePool.InsufficientVaultBalance.selector);
        pool.setVaultFloor(10 ether + 1 wei);

        // Owner adds 10 ether headroom above the floor, credits A with 10 ether, A spends all 10 ether.
        pool.fundAndLock{value: 10 ether}();
        pool.creditTenantFromVault(TENANT_A, 10 ether);
        vm.prank(adminA);
        pool.allocateSenderBudget(TENANT_A, accountA, 10 ether);

        _sponsor(accountA, 0, BIG_GAS, FEE_CAP, _mode0(TENANT_A), 10 ether);

        // Tenant B still holds 5 ether and the vault remains ABOVE water level W (15 >= 10).
        assertEq(pool.lockedBalance(), 15 ether);
        assertGe(pool.lockedBalance(), registry.waterLevel());
        assertTrue(registry.canSponsor(address(pool)), "pool stays sponsorable for tenant B");

        // Before syncing A's spent 10 ether, totalOutstandingWei is still 15 ether so setVaultMaxGasPrice
        // conservatively reverts when unpaused (15 < 15 + 10).
        vm.expectRevert(BreezePool.InsufficientVaultBalance.selector);
        pool.setVaultMaxGasPrice(FEE_CAP);

        // Permissionless sync restores headroom so setVaultMaxGasPrice succeeds.
        address[] memory senders = new address[](1);
        senders[0] = accountA;
        vm.prank(keeper);
        pool.sync(TENANT_A, senders, new uint8[](0));
        assertEq(pool.totalOutstandingWei(), 5 ether);
        pool.setVaultMaxGasPrice(FEE_CAP);
    }

    // ======================================================================
    // H2 Regression - Permissionless sync + revokeSenderBudget sync
    // ======================================================================
    function test_H2_PermissionlessSyncReclaimsHeadroomMode0AndMode1() public {
        pool.setVaultFloor(10 ether);
        pool.fundAndLock{value: 110 ether}();
        pool.setPaused(false);

        pool.creditTenantFromVault(TENANT_A, 50 ether);
        vm.prank(adminA);
        pool.allocateSenderBudget(TENANT_A, accountA, 30 ether);

        uint8[] memory bList = new uint8[](1);
        bList[0] = pool.bucketOf(TENANT_A, accountA);
        uint256[] memory bAmts = new uint256[](1);
        bAmts[0] = 20 ether;
        vm.prank(adminA);
        pool.fundBuckets(TENANT_A, bList, bAmts);

        // Spend 30 ether via Mode 0 and 10 ether via Mode 1 (actual settlement = 100% worst case).
        for (uint64 i = 0; i < 3; i++) {
            _sponsor(accountA, i, BIG_GAS, FEE_CAP, _mode0(TENANT_A), 10 ether);
        }
        (bytes memory pd1, ) = _mode1(signerAPk, TENANT_A, accountA, BIG_GAS, uint128(FEE_CAP), 1, bytes32("m1"));
        _sponsor(accountA, 3, BIG_GAS, FEE_CAP, pd1, 10 ether);

        // Before sync: locked = 70 ether, floor = 10 ether, totalOutstanding = 50 ether -> headroom = 10 ether.
        assertEq(pool.lockedBalance(), 70 ether);
        assertEq(pool.totalOutstandingWei(), 50 ether);
        vm.expectRevert(BreezePool.InsufficientVaultBalance.selector);
        pool.creditTenantFromVault(TENANT_B, 11 ether);

        // Any unprivileged keeper can sync both Mode 0 sender and Mode 1 bucket (including duplicates).
        address[] memory senders = new address[](2);
        senders[0] = accountA;
        senders[1] = accountA; // duplicate must not double-subtract
        uint8[] memory buckets = new uint8[](2);
        buckets[0] = bList[0];
        buckets[1] = bList[0]; // duplicate must not double-subtract

        vm.prank(keeper);
        uint256 consumed = pool.sync(TENANT_A, senders, buckets);
        assertEq(consumed, 40 ether);
        assertEq(pool.totalOutstandingWei(), 10 ether);
        assertEq(pool.syncedSenderBudget(TENANT_A, accountA), 0);
        assertEq(pool.syncedBucketBudget(TENANT_A, bList[0]), 10 ether);

        // Idempotent second sync returns 0.
        vm.prank(keeper);
        assertEq(pool.sync(TENANT_A, senders, buckets), 0);

        // Now headroom = 70 - 10 (floor) - 10 (outstanding) = 50 ether -> crediting 50 ether succeeds!
        pool.creditTenantFromVault(TENANT_B, 50 ether);
        assertEq(pool.totalOutstandingWei(), 60 ether);
    }

    function test_H2_RevokeSenderBudgetSyncsConsumedBeforeReturning() public {
        pool.fundAndLock{value: 20 ether}();
        pool.setPaused(false);
        pool.creditTenantFromVault(TENANT_A, 15 ether);

        vm.prank(adminA);
        pool.allocateSenderBudget(TENANT_A, accountA, 15 ether);
        assertEq(pool.totalOutstandingWei(), 15 ether);

        // Spend 10 ether via Mode 0 (live = 5, synced = 15, totalOutstanding = 15).
        _sponsor(accountA, 0, BIG_GAS, FEE_CAP, _mode0(TENANT_A), 10 ether);
        assertEq(pool.senderBudgetWei(TENANT_A, accountA), 5 ether);
        assertEq(pool.syncedSenderBudget(TENANT_A, accountA), 15 ether);
        assertEq(pool.totalOutstandingWei(), 15 ether);

        // Admin revokes 3 ether -> MUST sync 10 ether consumed first, leaving outstanding = 5 ether.
        vm.prank(adminA);
        pool.revokeSenderBudget(TENANT_A, accountA, 3 ether);

        assertEq(pool.senderBudgetWei(TENANT_A, accountA), 2 ether);
        assertEq(pool.syncedSenderBudget(TENANT_A, accountA), 2 ether);
        assertEq(pool.tenantUnallocatedWei(TENANT_A), 3 ether);
        assertEq(pool.totalOutstandingWei(), 5 ether);
    }

    // ======================================================================
    // M2 Regression - vaultGeneration clears stale budgets + pending-exit guards
    // ======================================================================
    function test_M2_VaultExitPausesBumpsGenResetsOutstandingAndBlocksPendingOps() public {
        pool.setVaultFloor(5 ether);
        pool.fundAndLock{value: 10 ether}();
        pool.setPaused(false);

        pool.creditTenantFromVault(TENANT_A, 2 ether);
        vm.prank(adminA);
        pool.allocateSenderBudget(TENANT_A, accountA, 2 ether);

        vm.prank(adminB);
        pool.fundTenant{value: 5 ether}(TENANT_B);

        assertEq(pool.vaultGeneration(), 0);
        assertEq(pool.totalOutstandingWei(), 7 ether);

        // requestVaultExit pauses, increments vaultGeneration, and resets totalOutstandingWei = 0.
        pool.requestVaultExit();
        assertTrue(pool.paused());
        assertEq(pool.vaultGeneration(), 1);
        assertEq(pool.totalOutstandingWei(), 0);

        // Prior-generation tenant balances are immediately zero in the new generation.
        assertEq(pool.tenantUnallocatedWei(TENANT_B), 0);
        assertEq(pool.senderBudgetWei(TENANT_A, accountA), 0);
        assertEq(pool.syncedSenderBudget(TENANT_A, accountA), 0);

        // While exit is pending, fundTenant / creditTenantFromVault / setPaused(false) all revert VaultExitPending.
        vm.prank(adminB);
        vm.expectRevert(BreezePool.VaultExitPending.selector);
        pool.fundTenant{value: 1 ether}(TENANT_B);

        vm.expectRevert(BreezePool.VaultExitPending.selector);
        pool.creditTenantFromVault(TENANT_A, 1 ether);

        vm.expectRevert(BreezePool.VaultExitPending.selector);
        pool.setPaused(false);

        // Complete exit, sweep, and re-fund with fresh 100 ether.
        vm.roll(block.number + registry.getWithdrawDelayBlocks());
        pool.claimVaultExit();
        pool.sweep(payable(treasury), 15 ether);

        pool.fundAndLock{value: 100 ether}();
        pool.setPaused(false);

        // Stale gen-0 budget is NOT honored.
        (BreezePool.Decision d, , ) =
            pool.checkPayment(_ctx(accountA, 0, 150_000_000, FEE_CAP, _mode0(TENANT_A)));
        assertEq(uint8(d), uint8(BreezePool.Decision.InsufficientBudget));

        // Full 95 ether headroom (100 - 5 floor) is creditable in gen 1.
        pool.creditTenantFromVault(TENANT_B, 95 ether);
        assertEq(pool.totalOutstandingWei(), 95 ether);
    }

    // ======================================================================
    // M3 Regression - defundBuckets reclaims & syncs bucket funds
    // ======================================================================
    function test_M3_DefundBucketsReclaimsStrandedFundsAndSyncsSpent() public {
        pool.fundAndLock{value: 20 ether}();
        pool.setPaused(false);
        pool.creditTenantFromVault(TENANT_A, 15 ether);

        uint8 bucketA = pool.bucketOf(TENANT_A, accountA); // bucket 1
        uint8[] memory b0 = new uint8[](2);
        b0[0] = 0;
        b0[1] = bucketA;
        uint256[] memory a0 = new uint256[](2);
        a0[0] = 2 ether;
        a0[1] = 13 ether;

        vm.prank(adminA);
        pool.fundBuckets(TENANT_A, b0, a0);

        // Spend 10 ether from bucketA via Mode 1 (live = 3 ether, synced = 13 ether).
        (bytes memory pd1, ) = _mode1(signerAPk, TENANT_A, accountA, BIG_GAS, uint128(FEE_CAP), 1, bytes32("d1"));
        _sponsor(accountA, 0, BIG_GAS, FEE_CAP, pd1, 10 ether);
        assertEq(pool.bucketBudgetWei(TENANT_A, bucketA), 3 ether);
        assertEq(pool.totalOutstandingWei(), 15 ether);

        // Defund 2 ether from bucket 0 and 2 ether from bucketA (with duplicate index test: 1 + 1).
        uint8[] memory defundIdx = new uint8[](3);
        defundIdx[0] = 0;
        defundIdx[1] = bucketA;
        defundIdx[2] = bucketA;
        uint256[] memory defundAmt = new uint256[](3);
        defundAmt[0] = 2 ether;
        defundAmt[1] = 1 ether;
        defundAmt[2] = 1 ether;

        vm.prank(adminA);
        pool.defundBuckets(TENANT_A, defundIdx, defundAmt);

        assertEq(pool.bucketBudgetWei(TENANT_A, 0), 0);
        assertEq(pool.syncedBucketBudget(TENANT_A, 0), 0);
        assertEq(pool.bucketBudgetWei(TENANT_A, bucketA), 1 ether);
        assertEq(pool.syncedBucketBudget(TENANT_A, bucketA), 1 ether);
        assertEq(pool.tenantUnallocatedWei(TENANT_A), 4 ether);
        assertEq(pool.totalOutstandingWei(), 5 ether); // 15 - 10 consumed = 5 (4 unalloc + 1 bucketA)

        // Over-defunding reverts InsufficientBucketBudget.
        uint8[] memory overIdx = new uint8[](1);
        overIdx[0] = bucketA;
        uint256[] memory overAmt = new uint256[](1);
        overAmt[0] = 1 ether + 1 wei;
        vm.prank(adminA);
        vm.expectRevert(BreezePool.InsufficientBucketBudget.selector);
        pool.defundBuckets(TENANT_A, overIdx, overAmt);
    }

    // ======================================================================
    // Low Regressions (L1, L2, L3, L5)
    // ======================================================================
    function test_L1_ZeroFeeAndZeroGasDeclinedWithZeroReservation() public {
        pool.fundAndLock{value: 10 ether}();
        pool.setPaused(false);
        pool.creditTenantFromVault(TENANT_A, 2 ether);
        vm.prank(adminA);
        pool.fundBuckets(TENANT_A, 1.6 ether);

        // Mode 0: zero maxFeePerGas declined with ZeroReservation and 0 writes.
        ISponsor.PaymentContext memory zeroFeeMode0 = _ctx(accountB, 0, 100_000, 0, _mode0(TENANT_A));
        (BreezePool.Decision d0, , ) = pool.checkPayment(zeroFeeMode0);
        assertEq(uint8(d0), uint8(BreezePool.Decision.ZeroReservation));
        vm.record();
        vm.prank(accountB);
        assertFalse(pool.willPay(zeroFeeMode0));
        (, bytes32[] memory w0) = vm.accesses(address(pool));
        assertEq(w0.length, 0);

        // Mode 0: zero gasLimit declined with ZeroReservation.
        (BreezePool.Decision dGas, , ) = pool.checkPayment(_ctx(accountA, 0, 0, 1 gwei, _mode0(TENANT_A)));
        assertEq(uint8(dGas), uint8(BreezePool.Decision.ZeroReservation));

        // Mode 1: zero maxFeePerGas declined and voucher is NOT burned.
        (bytes memory pd, bytes32 digest) =
            _mode1(signerAPk, TENANT_A, accountA, 200_000, uint128(FEE_CAP), 1, bytes32("z"));
        ISponsor.PaymentContext memory zeroFeeMode1 = _ctx(accountA, 0, 100_000, 0, pd);
        (BreezePool.Decision d1, , ) = pool.checkPayment(zeroFeeMode1);
        assertEq(uint8(d1), uint8(BreezePool.Decision.ZeroReservation));
        vm.prank(accountA);
        assertFalse(pool.willPay(zeroFeeMode1));
        assertFalse(pool.usedVoucher(TENANT_A, digest), "voucher must not be burned");
    }

    function test_L2_SignerRotationBumpsEpochAndPreventsRevival() public {
        pool.fundAndLock{value: 10 ether}();
        pool.setPaused(false);
        pool.creditTenantFromVault(TENANT_A, 1.6 ether);
        vm.prank(adminA);
        pool.fundBuckets(TENANT_A, 1.6 ether);

        (bytes memory pdEpoch1, ) =
            _mode1(signerAPk, TENANT_A, accountA, 200_000, uint128(FEE_CAP), 1, bytes32("r"));
        ISponsor.PaymentContext memory ctx = _ctx(accountA, 0, 100_000, 1 gwei, pdEpoch1);

        // Rotating signerA -> signerB bumps epoch 1 -> 2.
        vm.prank(adminA);
        pool.setVoucherSigner(TENANT_A, signerB);
        (, , , , , uint64 epochAfter1, , ) = pool.tenants(TENANT_A);
        assertEq(epochAfter1, 2);

        // Rotating back signerB -> signerA bumps epoch 2 -> 3; old epoch-1 voucher stays revoked.
        vm.prank(adminA);
        pool.setVoucherSigner(TENANT_A, signerA);
        (, , , , , uint64 epochAfter2, , ) = pool.tenants(TENANT_A);
        assertEq(epochAfter2, 3);

        (BreezePool.Decision dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.WrongEpoch));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));
    }

    function test_L3_VoucherTypehashUsesUint128MaxFeePerGas() public view {
        bytes32 expected = keccak256(
            "Voucher(bytes32 tenantId,address sender,address target,bytes4 selector,uint64 maxGasLimit,uint128 maxFeePerGas,uint64 epoch,bytes32 salt)"
        );
        assertEq(pool.VOUCHER_TYPEHASH(), expected);
    }

    function test_L5_TwoStepOwnershipTransferPreventsTypoLockout() public {
        address typo = address(0xdead);
        address newOwner = makeAddr("newOwner");

        // Typo only sets pendingOwner; current owner retains control.
        pool.transferOwnership(typo);
        assertEq(pool.owner(), address(this));
        assertEq(pool.pendingOwner(), typo);

        // Non-pending caller cannot accept.
        vm.prank(newOwner);
        vm.expectRevert(BreezePool.Unauthorized.selector);
        pool.acceptOwnership();

        // Owner recovers from typo by overwriting pendingOwner.
        pool.transferOwnership(newOwner);
        assertEq(pool.pendingOwner(), newOwner);

        // newOwner accepts and becomes owner.
        vm.prank(newOwner);
        pool.acceptOwnership();
        assertEq(pool.owner(), newOwner);
        assertEq(pool.pendingOwner(), address(0));
    }

    // ======================================================================
    // Fuzz Test - Solvency invariant across full lifecycle
    // ======================================================================
    struct SolvencyFuzzInput {
        uint96 rawFloor;
        uint96 rawInitialExtra;
        uint96 rawTenantFund;
        uint64 gas0;
        uint64 gas1;
        uint64 fee0;
        uint64 fee1;
        uint16 settleBps0;
        uint16 settleBps1;
    }

    function testFuzz_SolvencyAcrossCreditsFundingSpendingSyncRevokeDefund(SolvencyFuzzInput memory p) public {
        uint256 floor = bound(uint256(p.rawFloor), 1 ether, 50 ether);
        uint256 extra = bound(uint256(p.rawInitialExtra), 2 ether, 50 ether);
        uint256 tenantFund = bound(uint256(p.rawTenantFund), 1 ether, 20 ether);
        uint64 gas0 = uint64(bound(p.gas0, 1, 50_000_000));
        uint64 gas1 = uint64(bound(p.gas1, 1, 50_000_000));
        uint64 fee0 = uint64(bound(p.fee0, 1, FEE_CAP));
        uint64 fee1 = uint64(bound(p.fee1, 1, FEE_CAP));
        uint16 settleBps0 = uint16(bound(p.settleBps0, 0, 10_000));
        uint16 settleBps1 = uint16(bound(p.settleBps1, 0, 10_000));

        registry.setWaterLevel(floor);
        pool.setVaultFloor(floor);
        pool.fundAndLock{value: floor + extra}();
        pool.setPaused(false);
        assertGe(pool.lockedBalance(), pool.totalOutstandingWei() + pool.vaultFloorWei());

        // Credit full headroom + tenant self-fund.
        pool.creditTenantFromVault(TENANT_A, extra);
        vm.prank(adminA);
        pool.fundTenant{value: tenantFund}(TENANT_A);
        assertGe(pool.lockedBalance(), pool.totalOutstandingWei() + pool.vaultFloorWei());

        uint8 bucketA = pool.bucketOf(TENANT_A, accountA);
        uint8[] memory bs = new uint8[](1);
        bs[0] = bucketA;

        // Split between Mode 0 sender and Mode 1 bucket.
        {
            uint256 totalA = extra + tenantFund;
            uint256 forSender = totalA / 2;
            uint256[] memory amts = new uint256[](1);
            amts[0] = totalA - forSender;
            vm.startPrank(adminA);
            pool.allocateSenderBudget(TENANT_A, accountA, forSender);
            pool.fundBuckets(TENANT_A, bs, amts);
            vm.stopPrank();
        }
        assertGe(pool.lockedBalance(), pool.totalOutstandingWei() + pool.vaultFloorWei());

        // Spend via Mode 0 (actual settlement <= reserve).
        {
            uint256 res0 = uint256(gas0) * uint256(fee0);
            if (res0 <= pool.senderBudgetWei(TENANT_A, accountA)) {
                _sponsor(accountA, 0, gas0, fee0, _mode0(TENANT_A), (res0 * settleBps0) / 10_000);
                assertGe(pool.lockedBalance(), floor, "floor must never be breached");
            }
        }

        // Spend via Mode 1 (actual settlement <= reserve).
        {
            uint256 res1 = uint256(gas1) * uint256(fee1);
            if (res1 <= pool.bucketBudgetWei(TENANT_A, bucketA)) {
                (bytes memory pd1, ) =
                    _mode1(signerAPk, TENANT_A, accountA, gas1, uint128(fee1), 1, keccak256(abi.encode(gas1, fee1)));
                _sponsor(accountA, 1, gas1, fee1, pd1, (res1 * settleBps1) / 10_000);
                assertGe(pool.lockedBalance(), floor, "floor must never be breached");
            }
        }

        // Revoke half of remaining sender budget and defund half of remaining bucket budget.
        uint256 remSender = pool.senderBudgetWei(TENANT_A, accountA);
        if (remSender >= 2) {
            vm.prank(adminA);
            pool.revokeSenderBudget(TENANT_A, accountA, remSender / 2);
        }
        uint256 remBucket = pool.bucketBudgetWei(TENANT_A, bucketA);
        if (remBucket >= 2) {
            uint256[] memory defAmts = new uint256[](1);
            defAmts[0] = remBucket / 2;
            vm.prank(adminA);
            pool.defundBuckets(TENANT_A, bs, defAmts);
        }

        // Permissionless sync any remaining delta.
        address[] memory ss = new address[](1);
        ss[0] = accountA;
        vm.prank(keeper);
        pool.sync(TENANT_A, ss, bs);

        // Post-sync invariant MUST hold with exact equality or surplus from (reserve - actual).
        assertGe(pool.lockedBalance(), pool.totalOutstandingWei() + pool.vaultFloorWei());
        assertEq(
            pool.totalOutstandingWei(),
            pool.tenantUnallocatedWei(TENANT_A)
                + pool.senderBudgetWei(TENANT_A, accountA)
                + pool.bucketBudgetWei(TENANT_A, bucketA)
        );
    }
}

/// @notice Stateful handler driving randomized sequences of credits, funding, spending,
///         syncing, revoking, and defunding to prove solvency invariants.
contract BreezePoolHandler is Test {
    bytes32 public constant TENANT_A = keccak256("inv-tenant-a");
    bytes32 public constant TENANT_B = keccak256("inv-tenant-b");
    address public constant TARGET_APP = address(0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983);
    bytes4 public constant SEL_RUN = bytes4(keccak256("run(uint256)"));
    uint64 public constant MAX_GAS = 50_000_000;
    uint256 public constant FEE_CAP = 10 gwei;
    uint8 public constant NUM_BUCKETS = 4;

    AuditRegistry public registry;
    BreezePool public pool;

    address public adminA = makeAddr("invAdminA");
    address public adminB = makeAddr("invAdminB");
    uint256 public signerAPk = 0x1111;
    uint256 public signerBPk = 0x2222;

    address[3] public senders;
    uint256 public voucherSaltCounter;

    constructor(AuditRegistry registry_) {
        registry = registry_;
        pool = new BreezePool(address(registry_), makeAddr("invOperator"));

        senders[0] = address(0x1000000000000000000000000000000000000000); // bucket 0
        senders[1] = address(0x1000000000000000000000000000000000000001); // bucket 1
        senders[2] = address(0x1000000000000000000000000000000000000002); // bucket 2

        vm.deal(address(this), 10_000 ether);
        vm.deal(adminA, 1_000 ether);
        vm.deal(adminB, 1_000 ether);

        registry.setWaterLevel(20 ether);
        pool.setVaultMaxGasPrice(FEE_CAP);
        pool.setVaultFloor(20 ether);
        pool.fundAndLock{value: 50 ether}();
        pool.setPaused(false);

        pool.createTenant(TENANT_A, adminA, NUM_BUCKETS, MAX_GAS, FEE_CAP, vm.addr(signerAPk));
        pool.createTenant(TENANT_B, adminB, NUM_BUCKETS, MAX_GAS, FEE_CAP, vm.addr(signerBPk));

        vm.prank(adminA);
        pool.setAllowedTargetSelector(TENANT_A, TARGET_APP, SEL_RUN, true);
        vm.prank(adminB);
        pool.setAllowedTargetSelector(TENANT_B, TARGET_APP, SEL_RUN, true);
    }

    function _tenantFull(uint8 idx) internal view returns (bytes32 id, address admin, uint256 pk) {
        if (idx % 2 == 0) return (TENANT_A, adminA, signerAPk);
        return (TENANT_B, adminB, signerBPk);
    }

    function action_fundAndLock(uint96 amount) external {
        uint256 amt = bound(uint256(amount), 0.1 ether, 10 ether);
        if (address(this).balance < amt) return;
        pool.fundAndLock{value: amt}();
    }

    function action_creditTenant(uint8 tIdx, uint96 amount) external {
        (bytes32 tid, , ) = _tenantFull(tIdx);
        uint256 locked = pool.lockedBalance();
        uint256 floor = pool.vaultFloorWei();
        uint256 outstanding = pool.totalOutstandingWei();
        if (locked <= floor || locked - floor <= outstanding) return;
        uint256 maxCredit = locked - floor - outstanding;
        uint256 amt = bound(uint256(amount), 1, maxCredit);
        pool.creditTenantFromVault(tid, amt);
    }

    function action_fundTenant(uint8 tIdx, uint96 amount) external {
        (bytes32 tid, address admin, ) = _tenantFull(tIdx);
        uint256 amt = bound(uint256(amount), 0.01 ether, 5 ether);
        if (admin.balance < amt) return;
        vm.prank(admin);
        pool.fundTenant{value: amt}(tid);
    }

    function action_allocateSender(uint8 tIdx, uint8 sIdx, uint96 amount) external {
        (bytes32 tid, address admin, ) = _tenantFull(tIdx);
        uint256 unalloc = pool.tenantUnallocatedWei(tid);
        if (unalloc == 0) return;
        uint256 amt = bound(uint256(amount), 1, unalloc);
        vm.prank(admin);
        pool.allocateSenderBudget(tid, senders[sIdx % senders.length], amt);
    }

    function action_revokeSender(uint8 tIdx, uint8 sIdx, uint96 amount) external {
        (bytes32 tid, address admin, ) = _tenantFull(tIdx);
        address s = senders[sIdx % senders.length];
        uint256 cur = pool.senderBudgetWei(tid, s);
        if (cur == 0) return;
        uint256 amt = bound(uint256(amount), 1, cur);
        vm.prank(admin);
        pool.revokeSenderBudget(tid, s, amt);
    }

    function action_fundBuckets(uint8 tIdx, uint8 bIdx, uint96 amount) external {
        (bytes32 tid, address admin, ) = _tenantFull(tIdx);
        uint256 unalloc = pool.tenantUnallocatedWei(tid);
        if (unalloc == 0) return;
        uint256 amt = bound(uint256(amount), 1, unalloc);
        uint8[] memory bs = new uint8[](1);
        bs[0] = bIdx % NUM_BUCKETS;
        uint256[] memory amts = new uint256[](1);
        amts[0] = amt;
        vm.prank(admin);
        pool.fundBuckets(tid, bs, amts);
    }

    function action_defundBuckets(uint8 tIdx, uint8 bIdx, uint96 amount) external {
        (bytes32 tid, address admin, ) = _tenantFull(tIdx);
        uint8 b = bIdx % NUM_BUCKETS;
        uint256 cur = pool.bucketBudgetWei(tid, b);
        if (cur == 0) return;
        uint256 amt = bound(uint256(amount), 1, cur);
        uint8[] memory bs = new uint8[](1);
        bs[0] = b;
        uint256[] memory amts = new uint256[](1);
        amts[0] = amt;
        vm.prank(admin);
        pool.defundBuckets(tid, bs, amts);
    }

    function action_spendMode0(uint8 tIdx, uint8 sIdx, uint64 gasLimit, uint64 fee, uint16 settleBps) external {
        (bytes32 tid, , ) = _tenantFull(tIdx);
        address s = senders[sIdx % senders.length];
        uint256 budget = pool.senderBudgetWei(tid, s);
        if (budget == 0) return;

        gasLimit = uint64(bound(gasLimit, 1, MAX_GAS));
        fee = uint64(bound(fee, 1, FEE_CAP));
        uint256 reserve = uint256(gasLimit) * uint256(fee);
        if (reserve > budget) return;

        ISponsor.Call[] memory calls = new ISponsor.Call[](1);
        calls[0] = ISponsor.Call({to: TARGET_APP, value: 0, data: abi.encodeWithSelector(SEL_RUN, uint256(1))});
        ISponsor.PaymentContext memory ctx = ISponsor.PaymentContext({
            chainId: block.chainid,
            sender: s,
            nonce: 0,
            gasLimit: gasLimit,
            maxFeePerGas: fee,
            effectivePriorityFeePerGas: 1,
            calls: calls,
            payerData: abi.encodePacked(uint8(0x00), tid)
        });

        vm.prank(s);
        if (pool.willPay(ctx)) {
            uint256 actual = (reserve * bound(uint256(settleBps), 0, 10_000)) / 10_000;
            registry.settle(address(pool), actual);
        }
    }

    function _buildMode1PayerData(bytes32 tid, address s, uint256 pk, uint64 gasLimit, uint128 fee)
        internal
        returns (bytes memory)
    {
        bytes32 salt = bytes32(++voucherSaltCounter);
        bytes32 digest = pool.voucherDigest(tid, s, TARGET_APP, SEL_RUN, gasLimit, fee, 1, salt);
        (uint8 v, bytes32 r, bytes32 sigS) = vm.sign(pk, digest);
        return abi.encodePacked(uint8(0x01), tid, uint64(1), gasLimit, fee, salt, r, sigS, v);
    }

    function action_spendMode1(uint8 tIdx, uint8 sIdx, uint64 gasLimit, uint64 fee, uint16 settleBps) external {
        (bytes32 tid, , uint256 pk) = _tenantFull(tIdx);
        address s = senders[sIdx % senders.length];
        uint256 budget = pool.bucketBudgetWei(tid, pool.bucketOf(tid, s));
        if (budget == 0) return;

        gasLimit = uint64(bound(gasLimit, 1, MAX_GAS));
        fee = uint64(bound(fee, 1, FEE_CAP));
        uint256 reserve = uint256(gasLimit) * uint256(fee);
        if (reserve > budget) return;

        bytes memory pd = _buildMode1PayerData(tid, s, pk, gasLimit, uint128(fee));

        ISponsor.Call[] memory calls = new ISponsor.Call[](1);
        calls[0] = ISponsor.Call({to: TARGET_APP, value: 0, data: abi.encodeWithSelector(SEL_RUN, uint256(1))});
        ISponsor.PaymentContext memory ctx = ISponsor.PaymentContext({
            chainId: block.chainid,
            sender: s,
            nonce: 0,
            gasLimit: gasLimit,
            maxFeePerGas: fee,
            effectivePriorityFeePerGas: 1,
            calls: calls,
            payerData: pd
        });

        vm.prank(s);
        if (pool.willPay(ctx)) {
            uint256 actual = (reserve * bound(uint256(settleBps), 0, 10_000)) / 10_000;
            registry.settle(address(pool), actual);
        }
    }

    function action_sync(uint8 tIdx) external {
        (bytes32 tid, , ) = _tenantFull(tIdx);
        address[] memory ss = new address[](senders.length);
        for (uint256 i = 0; i < senders.length; i++) ss[i] = senders[i];
        uint8[] memory bs = new uint8[](NUM_BUCKETS);
        for (uint8 i = 0; i < NUM_BUCKETS; i++) bs[i] = i;
        pool.sync(tid, ss, bs);
    }

    function syncAll() external {
        address[] memory ss = new address[](senders.length);
        for (uint256 i = 0; i < senders.length; i++) ss[i] = senders[i];
        uint8[] memory bs = new uint8[](NUM_BUCKETS);
        for (uint8 i = 0; i < NUM_BUCKETS; i++) bs[i] = i;
        pool.sync(TENANT_A, ss, bs);
        pool.sync(TENANT_B, ss, bs);
    }

    function computeLiabilities() external view returns (uint256 liveTotal, uint256 unsyncedTotal) {
        bytes32[2] memory tids = [TENANT_A, TENANT_B];
        for (uint256 t = 0; t < 2; t++) {
            bytes32 tid = tids[t];
            liveTotal += pool.tenantUnallocatedWei(tid);
            for (uint256 i = 0; i < senders.length; i++) {
                uint256 cur = pool.senderBudgetWei(tid, senders[i]);
                uint256 syn = pool.syncedSenderBudget(tid, senders[i]);
                liveTotal += cur;
                unsyncedTotal += (syn - cur);
            }
            for (uint8 b = 0; b < NUM_BUCKETS; b++) {
                uint256 cur = pool.bucketBudgetWei(tid, b);
                uint256 syn = pool.syncedBucketBudget(tid, b);
                liveTotal += cur;
                unsyncedTotal += (syn - cur);
            }
        }
    }
}

contract BreezePoolInvariantTest is Test {
    AuditRegistry private registry;
    BreezePool private pool;
    BreezePoolHandler private handler;

    function setUp() public {
        registry = new AuditRegistry();
        handler = new BreezePoolHandler(registry);
        pool = handler.pool();

        bytes4[] memory selectors = new bytes4[](10);
        selectors[0] = handler.action_fundAndLock.selector;
        selectors[1] = handler.action_creditTenant.selector;
        selectors[2] = handler.action_fundTenant.selector;
        selectors[3] = handler.action_allocateSender.selector;
        selectors[4] = handler.action_revokeSender.selector;
        selectors[5] = handler.action_fundBuckets.selector;
        selectors[6] = handler.action_defundBuckets.selector;
        selectors[7] = handler.action_spendMode0.selector;
        selectors[8] = handler.action_spendMode1.selector;
        selectors[9] = handler.action_sync.selector;

        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// @notice Even before sync, true live liabilities + floor NEVER exceed locked balance,
    ///         and totalOutstandingWei == liveLiabilities + unsyncedConsumed.
    function invariant_LiveLiabilitiesAndFloorNeverExceedLocked() public view {
        (uint256 liveTotal, uint256 unsyncedTotal) = handler.computeLiabilities();
        uint256 locked = pool.lockedBalance();
        uint256 floor = pool.vaultFloorWei();

        assertEq(pool.totalOutstandingWei(), liveTotal + unsyncedTotal, "accounting mismatch");
        assertGe(locked, floor, "water-level floor breached");
        assertGe(locked, liveTotal + floor, "true solvency breached");
    }

    /// @notice After permissionless sync reconciles spent slots,
    ///         locked >= totalOutstandingWei + vaultFloorWei ALWAYS holds.
    function invariant_PostSyncLockedCoversOutstandingPlusFloor() public {
        handler.syncAll();
        (uint256 liveTotal, uint256 unsyncedTotal) = handler.computeLiabilities();
        assertEq(unsyncedTotal, 0, "all deltas synced");
        assertEq(pool.totalOutstandingWei(), liveTotal, "outstanding == live after sync");
        assertGe(
            pool.lockedBalance(),
            pool.totalOutstandingWei() + pool.vaultFloorWei(),
            "locked >= totalOutstandingWei + vaultFloorWei"
        );
    }
}
