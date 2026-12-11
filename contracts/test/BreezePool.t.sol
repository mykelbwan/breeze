// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {Test, console2} from "forge-std/Test.sol";
import {ISponsor, ISponsorRegistry} from "../src/ISponsor.sol";
import {BreezePool} from "../src/BreezePool.sol";

/// @notice Lightweight mock of Pharos SponsorRegistry for unit/fuzz testing.
contract MockSponsorRegistry is ISponsorRegistry {
    uint256 public constant WITHDRAW_DELAY_BLOCKS = 10;

    mapping(address => uint256) private _locked;
    mapping(address => uint256) private _maxGasPrice;
    mapping(address => uint256) private _withdrawAmount;
    mapping(address => uint256) private _withdrawReadyBlock;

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

contract BreezePoolTest is Test {
    uint256 private constant SECP256K1N =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    bytes32 private constant TENANT_A = keccak256("tenant-a");
    bytes32 private constant TENANT_B = keccak256("tenant-b");

    address private constant TARGET_APP = address(0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983);
    address private constant OTHER_TARGET = address(0x000000000000000000000000000000000000bEEF);
    bytes4 private constant SEL_RUN = bytes4(keccak256("run(uint256)"));
    bytes4 private constant SEL_PING = bytes4(keccak256("ping()"));

    uint64 private constant DEFAULT_MAX_GAS = 200_000;
    uint256 private constant DEFAULT_MAX_GAS_PRICE = 10 gwei;
    uint8 private constant DEFAULT_BUCKETS = 16;

    MockSponsorRegistry private registry;
    BreezePool private pool;

    address private owner;
    address private operator = makeAddr("operator");
    address private adminA = makeAddr("adminA");
    address private adminB = makeAddr("adminB");

    uint256 private signerAPk = 0xA11CE;
    address private signerA;
    uint256 private signerBPk = 0xB0B;
    address private signerB;

    // Pick senders with distinct mod-16 buckets for Mode 0x01 parallel write-set tests
    address private accountA = address(0x1000000000000000000000000000000000000001); // bucket 1
    address private accountB = address(0x2000000000000000000000000000000000000002); // bucket 2
    address private accountC = address(0x3000000000000000000000000000000000000003); // bucket 3

    function setUp() public {
        owner = address(this);
        signerA = vm.addr(signerAPk);
        signerB = vm.addr(signerBPk);

        registry = new MockSponsorRegistry();
        pool = new BreezePool(address(registry), operator);

        vm.deal(owner, 500 ether);
        vm.deal(adminA, 100 ether);
        vm.deal(adminB, 100 ether);

        // Configure vault & unpause for standard tests
        pool.setVaultMaxGasPrice(DEFAULT_MAX_GAS_PRICE);
        pool.fundAndLock{value: 200 ether}();
        pool.setPaused(false);

        // Create Tenant A & Tenant B
        pool.createTenant(TENANT_A, adminA, DEFAULT_BUCKETS, DEFAULT_MAX_GAS, DEFAULT_MAX_GAS_PRICE, signerA);
        pool.createTenant(TENANT_B, adminB, DEFAULT_BUCKETS, DEFAULT_MAX_GAS, DEFAULT_MAX_GAS_PRICE, signerB);

        // Credit tenants from vault & allowlist TARGET_APP.run(uint256)
        pool.creditTenantFromVault(TENANT_A, 10 ether);
        pool.creditTenantFromVault(TENANT_B, 10 ether);

        vm.startPrank(adminA);
        pool.setAllowedTargetSelector(TENANT_A, TARGET_APP, SEL_RUN, true);
        pool.allocateSenderBudget(TENANT_A, accountA, 1 ether);
        pool.fundBuckets(TENANT_A, 1.6 ether); // 0.1 ether per bucket across 16 buckets
        vm.stopPrank();

        vm.startPrank(adminB);
        pool.setAllowedTargetSelector(TENANT_B, TARGET_APP, SEL_RUN, true);
        pool.allocateSenderBudget(TENANT_B, accountB, 1 ether);
        pool.fundBuckets(TENANT_B, 1.6 ether);
        vm.stopPrank();
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    function _encodeMode0(bytes32 tenantId) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(0x00), tenantId);
    }

    function _signVoucherAndEncodeMode1(
        uint256 signerPk,
        bytes32 tenantId,
        address sender,
        address target,
        bytes4 selector,
        uint64 voucherMaxGasLimit,
        uint128 voucherMaxFeePerGas,
        uint64 epoch,
        bytes32 salt
    ) internal view returns (bytes memory payerData, bytes32 digest) {
        digest = pool.voucherDigest(
            tenantId,
            sender,
            target,
            selector,
            voucherMaxGasLimit,
            voucherMaxFeePerGas,
            epoch,
            salt
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        payerData = abi.encodePacked(
            uint8(0x01),
            tenantId,
            epoch,
            voucherMaxGasLimit,
            voucherMaxFeePerGas,
            salt,
            r,
            s,
            v
        );
    }

    function _buildCtx(
        address sender,
        uint64 nonce,
        uint64 gasLimit,
        uint256 maxFeePerGas,
        address target,
        uint256 value,
        bytes memory data,
        bytes memory payerData
    ) internal view returns (ISponsor.PaymentContext memory ctx) {
        ISponsor.Call[] memory calls = new ISponsor.Call[](1);
        calls[0] = ISponsor.Call({to: target, value: value, data: data});
        ctx = ISponsor.PaymentContext({
            chainId: block.chainid,
            sender: sender,
            nonce: nonce,
            gasLimit: gasLimit,
            maxFeePerGas: maxFeePerGas,
            effectivePriorityFeePerGas: 1 gwei,
            calls: calls,
            payerData: payerData
        });
    }

    function _defaultCallData() internal pure returns (bytes memory) {
        return abi.encodeWithSelector(SEL_RUN, uint256(1));
    }

    function _assertDisjointSlots(bytes32[] memory slotsA, bytes32[] memory slotsB) internal pure {
        for (uint256 i = 0; i < slotsA.length; i++) {
            for (uint256 j = 0; j < slotsB.length; j++) {
                assertTrue(slotsA[i] != slotsB[j], "overlapping storage write slot detected");
            }
        }
    }

    // -------------------------------------------------------------------------
    // 1. ERC-165 Probes
    // -------------------------------------------------------------------------

    function test_ERC165Probes() public view {
        assertTrue(pool.supportsInterface(0x01ffc9a7), "IERC165 must be true");
        assertTrue(pool.supportsInterface(0x1e0cf379), "ISponsor.willPay must be true");
        assertFalse(pool.supportsInterface(0xffffffff), "0xffffffff must be false");
        assertFalse(pool.supportsInterface(0x12345678), "random interface must be false");
    }

    // -------------------------------------------------------------------------
    // 2. Mode 0x00 (Per-Sender Budget)
    // -------------------------------------------------------------------------

    function test_Mode0_ApprovalDeductionAndEvent() public {
        uint64 gasLimit = 100_000;
        uint256 maxFee = 5 gwei;
        uint256 expectedReserve = uint256(gasLimit) * maxFee;
        uint256 beforeBudget = pool.remainingSenderBudgetWei(TENANT_A, accountA);

        ISponsor.PaymentContext memory ctx = _buildCtx(
            accountA,
            7,
            gasLimit,
            maxFee,
            TARGET_APP,
            0,
            _defaultCallData(),
            _encodeMode0(TENANT_A)
        );

        (BreezePool.Decision dec, uint256 resWei, uint256 remWei) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.Approved));
        assertEq(resWei, expectedReserve);
        assertEq(remWei, beforeBudget - expectedReserve);

        vm.expectEmit(true, true, true, true, address(pool));
        emit BreezePool.TenantQuotaReserved(TENANT_A, accountA, 7, 0x00, expectedReserve, beforeBudget - expectedReserve);

        vm.prank(accountA);
        uint256 gasBefore = gasleft();
        bool ok = pool.willPay(ctx);
        uint256 gasUsed = gasBefore - gasleft();
        console2.log("willPay Mode 0x00 gas:", gasUsed);

        assertTrue(ok);
        assertEq(pool.remainingSenderBudgetWei(TENANT_A, accountA), beforeBudget - expectedReserve);
    }

    function test_Mode0_AccountCZeroBudgetDeclined() public {
        ISponsor.PaymentContext memory ctx = _buildCtx(
            accountC,
            0,
            100_000,
            5 gwei,
            TARGET_APP,
            0,
            _defaultCallData(),
            _encodeMode0(TENANT_A)
        );

        (BreezePool.Decision dec, , uint256 rem) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.InsufficientBudget));
        assertEq(rem, 0);

        vm.prank(accountC);
        assertFalse(pool.willPay(ctx));
    }

    function test_Mode0_CrossTenantIsolation() public {
        // Account A has budget in TENANT_A, not TENANT_B
        ISponsor.PaymentContext memory ctxWrongTenant = _buildCtx(
            accountA,
            0,
            100_000,
            5 gwei,
            TARGET_APP,
            0,
            _defaultCallData(),
            _encodeMode0(TENANT_B)
        );
        vm.prank(accountA);
        assertFalse(pool.willPay(ctxWrongTenant));

        // Account B has budget in TENANT_B, not TENANT_A
        ISponsor.PaymentContext memory ctxBInA = _buildCtx(
            accountB,
            0,
            100_000,
            5 gwei,
            TARGET_APP,
            0,
            _defaultCallData(),
            _encodeMode0(TENANT_A)
        );
        vm.prank(accountB);
        assertFalse(pool.willPay(ctxBInA));

        // Both succeed in their own tenants without affecting each other
        uint256 balABefore = pool.remainingSenderBudgetWei(TENANT_A, accountA);
        uint256 balBBefore = pool.remainingSenderBudgetWei(TENANT_B, accountB);

        vm.prank(accountA);
        assertTrue(
            pool.willPay(_buildCtx(accountA, 0, 50_000, 2 gwei, TARGET_APP, 0, _defaultCallData(), _encodeMode0(TENANT_A)))
        );
        assertEq(pool.remainingSenderBudgetWei(TENANT_B, accountB), balBBefore);

        vm.prank(accountB);
        assertTrue(
            pool.willPay(_buildCtx(accountB, 0, 50_000, 2 gwei, TARGET_APP, 0, _defaultCallData(), _encodeMode0(TENANT_B)))
        );
        assertEq(pool.remainingSenderBudgetWei(TENANT_A, accountA), balABefore - 50_000 * 2 gwei);
    }

    function test_Mode0_PolicyDeclineCases() public {
        bytes memory pd = _encodeMode0(TENANT_A);

        // Sender mismatch: msg.sender is accountC, ctx.sender is accountA
        ISponsor.PaymentContext memory ctx = _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pd);
        vm.prank(accountC);
        assertFalse(pool.willPay(ctx));

        // Wrong target
        ctx = _buildCtx(accountA, 0, 100_000, 5 gwei, OTHER_TARGET, 0, _defaultCallData(), pd);
        (BreezePool.Decision dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.WrongTarget));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));

        // Wrong selector on allowlisted target
        ctx = _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, abi.encodeWithSelector(SEL_PING), pd);
        (dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.WrongSelector));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));

        // Short calldata (< 4 bytes)
        ctx = _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, hex"1234", pd);
        (dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.WrongSelector));

        // Nonzero value
        ctx = _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 1 wei, _defaultCallData(), pd);
        (dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.NonZeroValue));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));

        // Gas limit too high
        ctx = _buildCtx(accountA, 0, DEFAULT_MAX_GAS + 1, 5 gwei, TARGET_APP, 0, _defaultCallData(), pd);
        (dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.GasLimitTooHigh));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));

        // Gas price too high
        ctx = _buildCtx(accountA, 0, 100_000, DEFAULT_MAX_GAS_PRICE + 1, TARGET_APP, 0, _defaultCallData(), pd);
        (dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.GasPriceTooHigh));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));

        // Wrong chainId
        ctx = _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pd);
        ctx.chainId = 999999;
        (dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.WrongChain));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));

        // NotSingleCall (2 calls)
        ISponsor.Call[] memory twoCalls = new ISponsor.Call[](2);
        twoCalls[0] = ISponsor.Call({to: TARGET_APP, value: 0, data: _defaultCallData()});
        twoCalls[1] = ISponsor.Call({to: TARGET_APP, value: 0, data: _defaultCallData()});
        ctx = _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pd);
        ctx.calls = twoCalls;
        (dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.NotSingleCall));

        // Tenant paused
        vm.prank(adminA);
        pool.setTenantPaused(TENANT_A, true);
        ctx = _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pd);
        (dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.TenantPaused));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));
        vm.prank(adminA);
        pool.setTenantPaused(TENANT_A, false);

        // Global paused
        pool.setPaused(true);
        (dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.GlobalPaused));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));
        pool.setPaused(false);
    }

    function test_RevokeSenderBudgetReturnsToUnallocated() public {
        uint256 unallocBefore = pool.tenantUnallocatedWei(TENANT_A);
        uint256 senderBefore = pool.remainingSenderBudgetWei(TENANT_A, accountA);

        vm.prank(adminA);
        pool.revokeSenderBudget(TENANT_A, accountA, 0.4 ether);

        assertEq(pool.remainingSenderBudgetWei(TENANT_A, accountA), senderBefore - 0.4 ether);
        assertEq(pool.tenantUnallocatedWei(TENANT_A), unallocBefore + 0.4 ether);
    }

    // -------------------------------------------------------------------------
    // 3. Mode 0x01 (Sharded EIP-712 Voucher)
    // -------------------------------------------------------------------------

    function test_Mode1_ApprovalAndReplay() public {
        uint64 gasLimit = 100_000;
        uint256 maxFee = 5 gwei;
        uint256 expectedReserve = uint256(gasLimit) * maxFee;
        uint8 bucketA = pool.bucketOf(TENANT_A, accountA);
        uint256 beforeBucket = pool.remainingBucketBudgetWei(TENANT_A, bucketA);

        (bytes memory pd, bytes32 digest) = _signVoucherAndEncodeMode1(
            signerAPk,
            TENANT_A,
            accountA,
            TARGET_APP,
            SEL_RUN,
            150_000,
            uint128(10 gwei),
            1,
            bytes32(uint256(1))
        );
        assertEq(pd.length, 162);

        ISponsor.PaymentContext memory ctx = _buildCtx(accountA, 11, gasLimit, maxFee, TARGET_APP, 0, _defaultCallData(), pd);

        vm.expectEmit(true, true, true, true, address(pool));
        emit BreezePool.TenantQuotaReserved(TENANT_A, accountA, 11, 0x01, expectedReserve, beforeBucket - expectedReserve);

        vm.prank(accountA);
        uint256 gasBefore = gasleft();
        bool ok = pool.willPay(ctx);
        uint256 gasUsed = gasBefore - gasleft();
        console2.log("willPay Mode 0x01 gas:", gasUsed);

        assertTrue(ok);
        assertTrue(pool.usedVoucher(TENANT_A, digest));
        assertEq(pool.remainingBucketBudgetWei(TENANT_A, bucketA), beforeBucket - expectedReserve);

        // Replay must fail with VoucherUsed
        (BreezePool.Decision dec, , ) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.VoucherUsed));
        vm.prank(accountA);
        assertFalse(pool.willPay(ctx));
    }

    function test_Mode1_AccountCSpoofAndVoucherBounds() public {
        (bytes memory pdForA, ) = _signVoucherAndEncodeMode1(
            signerAPk,
            TENANT_A,
            accountA,
            TARGET_APP,
            SEL_RUN,
            150_000,
            uint128(6 gwei),
            1,
            bytes32(uint256(2))
        );

        // Account C spoofing Account A's voucher must fail with InvalidSignature
        ISponsor.PaymentContext memory spoofCtx =
            _buildCtx(accountC, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pdForA);
        (BreezePool.Decision dec, , ) = pool.checkPayment(spoofCtx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.InvalidSignature));
        vm.prank(accountC);
        assertFalse(pool.willPay(spoofCtx));

        // Exceeding voucherMaxGasLimit (even within tenant maxGasLimit = 200_000)
        ISponsor.PaymentContext memory overGasCtx =
            _buildCtx(accountA, 12, 150_001, 5 gwei, TARGET_APP, 0, _defaultCallData(), pdForA);
        (dec, , ) = pool.checkPayment(overGasCtx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.GasLimitTooHigh));

        // Exceeding voucherMaxFeePerGas (even within tenant maxFeePerGas = 10 gwei)
        ISponsor.PaymentContext memory overFeeCtx =
            _buildCtx(accountA, 12, 100_000, 7 gwei, TARGET_APP, 0, _defaultCallData(), pdForA);
        (dec, , ) = pool.checkPayment(overFeeCtx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.GasPriceTooHigh));

        // Voucher disabled when voucherSigner is zeroed
        vm.prank(adminA);
        pool.setVoucherSigner(TENANT_A, address(0));
        ISponsor.PaymentContext memory validCtx =
            _buildCtx(accountA, 12, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pdForA);
        (dec, , ) = pool.checkPayment(validCtx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.VoucherDisabled));
    }

    function test_Mode1_BumpEpochRevocationAndMalleableHighS() public {
        (bytes memory pdEpoch1, ) = _signVoucherAndEncodeMode1(
            signerAPk,
            TENANT_A,
            accountA,
            TARGET_APP,
            SEL_RUN,
            150_000,
            uint128(10 gwei),
            1,
            bytes32(uint256(2))
        );

        // Deterministic revocation via bumpTenantEpoch (no block.timestamp!)
        vm.prank(adminA);
        pool.bumpTenantEpoch(TENANT_A);

        ISponsor.PaymentContext memory staleEpochCtx =
            _buildCtx(accountA, 12, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pdEpoch1);
        (BreezePool.Decision dec, , ) = pool.checkPayment(staleEpochCtx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.WrongEpoch));
        vm.prank(accountA);
        assertFalse(pool.willPay(staleEpochCtx));

        // Malleable high-s signature rejection on new epoch = 2
        bytes32 digestEpoch2 = pool.voucherDigest(
            TENANT_A,
            accountA,
            TARGET_APP,
            SEL_RUN,
            150_000,
            10 gwei,
            2,
            bytes32(uint256(3))
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerAPk, digestEpoch2);
        bytes32 highS = bytes32(SECP256K1N - uint256(s));
        uint8 flippedV = v == 27 ? 28 : 27;
        bytes memory malleablePd = abi.encodePacked(
            uint8(0x01),
            TENANT_A,
            uint64(2),
            uint64(150_000),
            uint128(10 gwei),
            bytes32(uint256(3)),
            r,
            highS,
            flippedV
        );
        ISponsor.PaymentContext memory malleableCtx =
            _buildCtx(accountA, 13, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), malleablePd);
        (dec, , ) = pool.checkPayment(malleableCtx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.InvalidSignature));
        vm.prank(accountA);
        assertFalse(pool.willPay(malleableCtx));
    }

    function test_Mode1_MalformedPayerDataReturnsFalseWithoutReverting() public {
        bytes[] memory badPayloads = new bytes[](6);
        badPayloads[0] = hex"";
        badPayloads[1] = hex"00";
        badPayloads[2] = abi.encodePacked(uint8(0x00), TENANT_A, uint8(0xff)); // 34 bytes
        badPayloads[3] = abi.encodePacked(uint8(0x01), TENANT_A); // 33 bytes for mode 1
        badPayloads[4] = abi.encodePacked(uint8(0x02), TENANT_A); // unknown mode
        badPayloads[5] = new bytes(200); // oversized

        for (uint256 i = 0; i < badPayloads.length; i++) {
            ISponsor.PaymentContext memory ctx =
                _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), badPayloads[i]);
            (BreezePool.Decision dec, , ) = pool.checkPayment(ctx);
            assertEq(uint8(dec), uint8(BreezePool.Decision.InvalidPayerData));

            vm.prank(accountA);
            assertFalse(pool.willPay(ctx));
        }
    }

    // -------------------------------------------------------------------------
    // 4. Parallel Write-Set Verification (vm.record + vm.accesses)
    // -------------------------------------------------------------------------

    function test_ParallelWriteSet_Mode0_Exactly1SlotAndDisjoint() public {
        // Call 1: accountA in TENANT_A
        ISponsor.PaymentContext memory ctxA =
            _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), _encodeMode0(TENANT_A));

        vm.record();
        vm.prank(accountA);
        assertTrue(pool.willPay(ctxA));
        (, bytes32[] memory writesA) = vm.accesses(address(pool));
        assertEq(writesA.length, 1, "Mode 0x00 must write exactly 1 slot");

        // Call 2: accountB in TENANT_B
        ISponsor.PaymentContext memory ctxB =
            _buildCtx(accountB, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), _encodeMode0(TENANT_B));

        vm.record();
        vm.prank(accountB);
        assertTrue(pool.willPay(ctxB));
        (, bytes32[] memory writesB) = vm.accesses(address(pool));
        assertEq(writesB.length, 1, "Mode 0x00 must write exactly 1 slot");

        // Also test two different senders in the SAME tenant
        vm.prank(adminA);
        pool.allocateSenderBudget(TENANT_A, accountB, 1 ether);
        ISponsor.PaymentContext memory ctxBInA =
            _buildCtx(accountB, 1, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), _encodeMode0(TENANT_A));

        vm.record();
        vm.prank(accountB);
        assertTrue(pool.willPay(ctxBInA));
        (, bytes32[] memory writesBInA) = vm.accesses(address(pool));
        assertEq(writesBInA.length, 1, "Mode 0x00 same tenant diff sender must write 1 slot");

        _assertDisjointSlots(writesA, writesB);
        _assertDisjointSlots(writesA, writesBInA);
        _assertDisjointSlots(writesB, writesBInA);
    }

    function test_ParallelWriteSet_Mode1_Exactly2SlotsAndDisjoint() public {
        // Ensure accountA and accountB map to different buckets in TENANT_A
        assertTrue(pool.bucketOf(TENANT_A, accountA) != pool.bucketOf(TENANT_A, accountB));

        (bytes memory pdA, ) = _signVoucherAndEncodeMode1(
            signerAPk, TENANT_A, accountA, TARGET_APP, SEL_RUN, 150_000, uint128(10 gwei), 1, bytes32(uint256(101))
        );
        (bytes memory pdB_SameTenant, ) = _signVoucherAndEncodeMode1(
            signerAPk, TENANT_A, accountB, TARGET_APP, SEL_RUN, 150_000, uint128(10 gwei), 1, bytes32(uint256(102))
        );
        (bytes memory pdB_OtherTenant, ) = _signVoucherAndEncodeMode1(
            signerBPk, TENANT_B, accountB, TARGET_APP, SEL_RUN, 150_000, uint128(10 gwei), 1, bytes32(uint256(103))
        );

        ISponsor.PaymentContext memory ctxA = _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pdA);
        ISponsor.PaymentContext memory ctxB1 =
            _buildCtx(accountB, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pdB_SameTenant);
        ISponsor.PaymentContext memory ctxB2 =
            _buildCtx(accountB, 1, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), pdB_OtherTenant);

        vm.record();
        vm.prank(accountA);
        assertTrue(pool.willPay(ctxA));
        (, bytes32[] memory writesA) = vm.accesses(address(pool));
        assertEq(writesA.length, 2, "Mode 0x01 must write exactly 2 slots");

        vm.record();
        vm.prank(accountB);
        assertTrue(pool.willPay(ctxB1));
        (, bytes32[] memory writesB1) = vm.accesses(address(pool));
        assertEq(writesB1.length, 2, "Mode 0x01 must write exactly 2 slots");

        vm.record();
        vm.prank(accountB);
        assertTrue(pool.willPay(ctxB2));
        (, bytes32[] memory writesB2) = vm.accesses(address(pool));
        assertEq(writesB2.length, 2, "Mode 0x01 must write exactly 2 slots");

        _assertDisjointSlots(writesA, writesB1);
        _assertDisjointSlots(writesA, writesB2);
        _assertDisjointSlots(writesB1, writesB2);
    }

    function test_ParallelWriteSet_DeclinedCallsWrite0Slots() public {
        // Declined Mode 0x00 (zero budget)
        ISponsor.PaymentContext memory ctxZero =
            _buildCtx(accountC, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), _encodeMode0(TENANT_A));
        vm.record();
        vm.prank(accountC);
        assertFalse(pool.willPay(ctxZero));
        (, bytes32[] memory writes1) = vm.accesses(address(pool));
        assertEq(writes1.length, 0, "Declined Mode 0x00 must write 0 slots");

        // Declined malformed payerData
        ISponsor.PaymentContext memory ctxBad =
            _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), hex"deadbeef");
        vm.record();
        vm.prank(accountA);
        assertFalse(pool.willPay(ctxBad));
        (, bytes32[] memory writes2) = vm.accesses(address(pool));
        assertEq(writes2.length, 0, "Malformed payerData must write 0 slots");

        // Declined sender mismatch
        ISponsor.PaymentContext memory ctxMismatch =
            _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), _encodeMode0(TENANT_A));
        vm.record();
        vm.prank(accountC);
        assertFalse(pool.willPay(ctxMismatch));
        (, bytes32[] memory writes3) = vm.accesses(address(pool));
        assertEq(writes3.length, 0, "Sender mismatch must write 0 slots");
    }

    // -------------------------------------------------------------------------
    // 5. Vault, Solvency & Access Control
    // -------------------------------------------------------------------------

    function test_DeployPausedAndOperatorPermissions() public {
        BreezePool fresh = new BreezePool(address(registry), operator);
        assertTrue(fresh.paused(), "must deploy paused");

        // Operator cannot unpause
        vm.prank(operator);
        vm.expectRevert(BreezePool.Unauthorized.selector);
        fresh.setPaused(false);

        // Owner unpauses, then operator can emergency-pause
        fresh.setPaused(false);
        assertFalse(fresh.paused());

        vm.prank(operator);
        fresh.setPaused(true);
        assertTrue(fresh.paused());

        // Operator cannot requestVaultExit
        vm.prank(operator);
        vm.expectRevert(BreezePool.Unauthorized.selector);
        fresh.requestVaultExit();
    }

    function test_TenantAdminIsolationAndCannotExitVault() public {
        // adminA cannot touch TENANT_B
        vm.prank(adminA);
        vm.expectRevert(BreezePool.Unauthorized.selector);
        pool.setTenantPaused(TENANT_B, true);

        vm.prank(adminA);
        vm.expectRevert(BreezePool.Unauthorized.selector);
        pool.allocateSenderBudget(TENANT_B, accountA, 0.1 ether);

        // adminA cannot trigger vault exit or setVaultMaxGasPrice
        vm.prank(adminA);
        vm.expectRevert(BreezePool.Unauthorized.selector);
        pool.requestVaultExit();

        vm.prank(adminA);
        vm.expectRevert(BreezePool.Unauthorized.selector);
        pool.setVaultMaxGasPrice(1 gwei);
    }

    function test_FundTenantAndCreditSolvency() public {
        uint256 lockedBefore = pool.lockedBalance();
        uint256 unallocBefore = pool.tenantUnallocatedWei(TENANT_A);

        vm.prank(adminA);
        pool.fundTenant{value: 5 ether}(TENANT_A);

        assertEq(pool.lockedBalance(), lockedBefore + 5 ether);
        assertEq(pool.tenantUnallocatedWei(TENANT_A), unallocBefore + 5 ether);

        // Remaining unallocated locked vault = 200 (initial) - 20 (credited A+B) = 180 ether
        // Trying to credit 181 ether must revert InsufficientVaultBalance (cannot double-credit fundTenant's 5 ether)
        vm.expectRevert(BreezePool.InsufficientVaultBalance.selector);
        pool.creditTenantFromVault(TENANT_A, 181 ether);

        // Crediting exact remaining 180 ether succeeds
        pool.creditTenantFromVault(TENANT_A, 180 ether);
    }

    function test_VaultExitClaimAndSweep() public {
        (uint256 lockedWei, uint256 maxGasPriceWei, uint256 pendingWei, uint256 readyBlock, bool isPaused) =
            pool.vaultStatus();
        assertEq(lockedWei, 200 ether);
        assertEq(maxGasPriceWei, DEFAULT_MAX_GAS_PRICE);
        assertEq(pendingWei, 0);
        assertEq(readyBlock, 0);
        assertFalse(isPaused);

        pool.requestVaultExit();
        (lockedWei, , pendingWei, readyBlock, ) = pool.vaultStatus();
        assertEq(lockedWei, 0);
        assertEq(pendingWei, 200 ether);
        assertEq(readyBlock, block.number + registry.getWithdrawDelayBlocks());

        vm.roll(readyBlock);
        pool.claimVaultExit();
        assertEq(address(pool).balance, 200 ether);

        address payable treasury = payable(makeAddr("treasury"));
        pool.sweep(treasury, 200 ether);
        assertEq(treasury.balance, 200 ether);
    }

    function test_FundSpecificBuckets() public {
        uint8[] memory buckets = new uint8[](2);
        buckets[0] = 0;
        buckets[1] = 15;
        uint256[] memory amounts = new uint256[](2);
        amounts[0] = 0.25 ether;
        amounts[1] = 0.75 ether;

        uint256 b0Before = pool.remainingBucketBudgetWei(TENANT_A, 0);
        uint256 b15Before = pool.remainingBucketBudgetWei(TENANT_A, 15);

        vm.prank(adminA);
        pool.fundBuckets(TENANT_A, buckets, amounts);

        assertEq(pool.remainingBucketBudgetWei(TENANT_A, 0), b0Before + 0.25 ether);
        assertEq(pool.remainingBucketBudgetWei(TENANT_A, 15), b15Before + 0.75 ether);
    }

    // -------------------------------------------------------------------------
    // 6. Fuzz Tests
    // -------------------------------------------------------------------------

    function testFuzz_MalformedPayerDataNeverReverts(bytes calldata badPayerData) public {
        // Exclude the exact valid Mode 0x00 payload for TENANT_A so we know it must decline cleanly
        vm.assume(keccak256(badPayerData) != keccak256(_encodeMode0(TENANT_A)));

        ISponsor.PaymentContext memory ctx =
            _buildCtx(accountA, 0, 100_000, 5 gwei, TARGET_APP, 0, _defaultCallData(), badPayerData);

        (BreezePool.Decision dec, , ) = pool.checkPayment(ctx);
        assertTrue(dec != BreezePool.Decision.Approved);

        vm.prank(accountA);
        bool ok = pool.willPay(ctx);
        assertFalse(ok);
    }

    function testFuzz_ReservationMath(uint64 gasLimit, uint128 maxFeePerGas) public {
        gasLimit = uint64(bound(gasLimit, 1, DEFAULT_MAX_GAS));
        maxFeePerGas = uint128(bound(maxFeePerGas, 1, DEFAULT_MAX_GAS_PRICE));

        uint256 expectedReserve = uint256(gasLimit) * uint256(maxFeePerGas);
        uint256 beforeBudget = pool.remainingSenderBudgetWei(TENANT_A, accountA);

        ISponsor.PaymentContext memory ctx =
            _buildCtx(accountA, 0, gasLimit, uint256(maxFeePerGas), TARGET_APP, 0, _defaultCallData(), _encodeMode0(TENANT_A));

        (BreezePool.Decision dec, uint256 reserveWei, uint256 remainingWei) = pool.checkPayment(ctx);
        assertEq(uint8(dec), uint8(BreezePool.Decision.Approved));
        assertEq(reserveWei, expectedReserve);
        assertEq(remainingWei, beforeBudget - expectedReserve);

        vm.prank(accountA);
        assertTrue(pool.willPay(ctx));
        assertEq(pool.remainingSenderBudgetWei(TENANT_A, accountA), beforeBudget - expectedReserve);
    }
}
