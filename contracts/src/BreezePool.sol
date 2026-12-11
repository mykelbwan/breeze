// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {ISponsor, ISponsorRegistry} from "./ISponsor.sol";

/// @title BreezePool
/// @notice Parallel-safe, multi-tenant native 0x53 sponsor policy contract for Pharos Atlantic Testnet.
/// @dev Clears the SponsorRegistry water-level floor once and allows independent tenants to share the vault
///      with hard per-tenant budget isolation, deterministic policy enforcement, and zero cross-tenant or
///      cross-sender storage write contention inside `willPay`.
///
///      Trust & Custody Model (Trusted Operator Exit Custody):
///      - `owner` (recommended: multisig/timelock) is the trusted vault custodian and alone controls
///        `SponsorRegistry` exit functions (`requestVaultExit`, `claimVaultExit`, `sweep`).
///      - `SponsorRegistry.withdraw(amount)` requires withdrawing the full locked balance, which includes
///        both owner-locked water-level floor funds and tenant deposits made via `fundTenant`.
///      - Calling `requestVaultExit()` atomically pauses sponsorship, bumps `vaultGeneration` (zeroing
///        all prior-generation tenant budgets), and resets `totalOutstandingWei = 0`.
///      - There is no on-chain tenant refund queue; any post-exit settlement or refund of unused tenant
///        deposits after `claimVaultExit()` and `sweep()` is handled off-chain by the trusted owner.
contract BreezePool is ISponsor {
    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------

    bytes4 private constant INTERFACE_ID_ERC165 = 0x01ffc9a7;
    bytes4 private constant INTERFACE_ID_ISPONSOR = ISponsor.willPay.selector; // 0x1e0cf379

    uint8 public constant MODE_PER_SENDER = 0x00;
    uint8 public constant MODE_VOUCHER = 0x01;

    uint256 public constant PAYER_DATA_LEN_PER_SENDER = 33;
    uint256 public constant PAYER_DATA_LEN_VOUCHER = 162;

    uint8 public constant MIN_BUCKETS = 1;
    uint8 public constant MAX_BUCKETS = 64;

    uint256 private constant SECP256K1N_HALF =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 private constant EIP712_DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 private constant NAME_HASH = keccak256("BreezePool");
    bytes32 private constant VERSION_HASH = keccak256("1");

    bytes32 public constant VOUCHER_TYPEHASH = keccak256(
        "Voucher(bytes32 tenantId,address sender,address target,bytes4 selector,uint64 maxGasLimit,uint128 maxFeePerGas,uint64 epoch,bytes32 salt)"
    );

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------

    enum Decision {
        Approved,
        GlobalPaused,
        TenantNotFound,
        TenantPaused,
        WrongChain,
        SenderMismatch,
        NotSingleCall,
        WrongTarget,
        NonZeroValue,
        WrongSelector,
        GasLimitTooHigh,
        GasPriceTooHigh,
        InvalidPayerData,
        VoucherDisabled,
        WrongEpoch,
        VoucherUsed,
        InvalidSignature,
        InsufficientBudget,
        ZeroReservation
    }

    struct TenantConfig {
        bool exists;
        bool paused;
        uint8 numBuckets;
        address admin;
        address voucherSigner;
        uint64 epoch;
        uint64 maxGasLimit;
        uint256 maxFeePerGas;
    }

    struct EvalResult {
        Decision decision;
        uint8 mode;
        uint8 bucket;
        uint64 generation;
        bytes32 tenantId;
        bytes32 digest;
        uint256 reserveWei;
        uint256 remainingWei;
    }

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------

    error ZeroAddress();
    error ZeroAmount();
    error Unauthorized();
    error InvalidTenantId();
    error TenantAlreadyExists();
    error TenantDoesNotExist();
    error InvalidBucketCount();
    error InvalidBucketIndex();
    error InvalidCap();
    error ArrayLengthMismatch();
    error InsufficientVaultBalance();
    error InsufficientUnallocatedBudget();
    error InsufficientSenderBudget();
    error InsufficientBucketBudget();
    error VaultExitPending();
    error TransferFailed();

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------

    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event OperatorUpdated(address indexed previousOperator, address indexed newOperator);
    event GlobalPauseUpdated(bool paused, address indexed caller);
    event VaultMaxGasPriceUpdated(uint256 maxGasPriceWei);
    event VaultFloorUpdated(uint256 previousFloorWei, uint256 newFloorWei);
    event VaultFundedAndLocked(address indexed caller, uint256 amountWei);
    event VaultExitRequested(uint256 amountWei, uint64 newVaultGeneration);
    event VaultExitClaimed();
    event VaultSwept(address indexed to, uint256 amountWei);

    event TenantCreated(
        bytes32 indexed tenantId,
        address indexed admin,
        uint8 numBuckets,
        uint64 maxGasLimit,
        uint256 maxFeePerGas,
        address voucherSigner
    );
    event TenantAdminUpdated(bytes32 indexed tenantId, address indexed previousAdmin, address indexed newAdmin);
    event TenantPauseUpdated(bytes32 indexed tenantId, bool paused);
    event TenantCapsUpdated(bytes32 indexed tenantId, uint64 maxGasLimit, uint256 maxFeePerGas);
    event TenantTargetSelectorUpdated(
        bytes32 indexed tenantId,
        address indexed target,
        bytes4 indexed selector,
        bool allowed
    );
    event TenantVoucherSignerUpdated(bytes32 indexed tenantId, address indexed voucherSigner);
    event TenantEpochBumped(bytes32 indexed tenantId, uint64 newEpoch);
    event TenantFunded(bytes32 indexed tenantId, address indexed funder, uint256 amountWei);
    event TenantCreditedFromVault(bytes32 indexed tenantId, uint256 amountWei);
    event SenderBudgetAllocated(bytes32 indexed tenantId, address indexed sender, uint256 amountWei, uint256 newBudgetWei);
    event SenderBudgetRevoked(bytes32 indexed tenantId, address indexed sender, uint256 amountWei, uint256 newBudgetWei);
    event BucketsFunded(bytes32 indexed tenantId, uint256 totalAmountWei);
    event BucketsDefunded(bytes32 indexed tenantId, uint256 totalAmountWei);
    event BudgetSynced(bytes32 indexed tenantId, uint256 consumedWei, uint256 newTotalOutstandingWei);

    event TenantQuotaReserved(
        bytes32 indexed tenantId,
        address indexed sender,
        uint64 indexed nonce,
        uint8 mode,
        uint256 reservedWei,
        uint256 remainingWei
    );

    // -------------------------------------------------------------------------
    // Immutables & Storage
    // -------------------------------------------------------------------------

    ISponsorRegistry public immutable registry;
    uint256 private immutable INITIAL_CHAIN_ID;
    bytes32 private immutable INITIAL_DOMAIN_SEPARATOR;

    address public owner;
    // Packed into a single 32-byte storage slot (20 + 1 + 8 = 29 bytes) so `willPay` reads
    // `paused` and `vaultGeneration` in one cold SLOAD.
    address public operator;
    bool public paused;
    uint64 public vaultGeneration;

    address public pendingOwner;

    /// @notice Protected SponsorRegistry water-level floor (W) that tenant credits may not consume.
    /// @dev Enforced in `setPaused(false)`, `creditTenantFromVault`, and (when unpaused)
    ///      `setVaultFloor` / `setVaultMaxGasPrice`. Never read or written inside `willPay`.
    uint256 public vaultFloorWei;

    /// @notice Upper bound on outstanding tenant liabilities in the current `vaultGeneration`.
    /// @dev Equals sum(tenantUnallocatedWei) + sum(syncedSenderBudget) + sum(syncedBucketBudget)
    ///      for `vaultGeneration`. Reconciled downward via permissionless `sync(...)` or admin
    ///      budget mutations. Never read or written inside `willPay`.
    uint256 public totalOutstandingWei;

    mapping(bytes32 => TenantConfig) public tenants;
    mapping(bytes32 => mapping(address => mapping(bytes4 => bool))) public allowedTargetSelector;
    mapping(bytes32 => mapping(address => uint256)) public allowedTargetSelectorCount;

    /// @notice Generation-keyed unallocated tenant budgets.
    mapping(uint64 => mapping(bytes32 => uint256)) internal _tenantUnallocatedWei;

    /// @notice Mode 0x00 generation-keyed per-sender budget slot (sole write slot in Mode 0x00 `willPay`).
    mapping(uint64 => mapping(bytes32 => mapping(address => uint256))) internal _senderBudgetWei;

    /// @notice Mode 0x01 generation-keyed sharded bucket budget slot (write slot #1 in Mode 0x01 `willPay`).
    mapping(uint64 => mapping(bytes32 => mapping(uint8 => uint256))) internal _bucketBudgetWei;

    /// @notice Last-synced per-sender budget snapshot for permissionless `totalOutstandingWei` reconciliation.
    mapping(uint64 => mapping(bytes32 => mapping(address => uint256))) internal _syncedSenderBudget;

    /// @notice Last-synced per-bucket budget snapshot for permissionless `totalOutstandingWei` reconciliation.
    mapping(uint64 => mapping(bytes32 => mapping(uint8 => uint256))) internal _syncedBucketBudget;

    /// @notice Mode 0x01 voucher replay protection slot (write slot #2 in Mode 0x01 `willPay`).
    mapping(bytes32 => mapping(bytes32 => bool)) public usedVoucher;

    // -------------------------------------------------------------------------
    // Modifiers
    // -------------------------------------------------------------------------

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier onlyTenantAdmin(bytes32 tenantId) {
        TenantConfig storage tenant = tenants[tenantId];
        if (!tenant.exists) revert TenantDoesNotExist();
        if (msg.sender != tenant.admin) revert Unauthorized();
        _;
    }

    // -------------------------------------------------------------------------
    // Constructor & Receive
    // -------------------------------------------------------------------------

    constructor(address registry_, address operator_) {
        if (registry_ == address(0) || operator_ == address(0)) revert ZeroAddress();
        registry = ISponsorRegistry(registry_);
        owner = msg.sender;
        operator = operator_;
        paused = true;

        INITIAL_CHAIN_ID = block.chainid;
        INITIAL_DOMAIN_SEPARATOR = _computeDomainSeparator();

        emit OwnershipTransferred(address(0), msg.sender);
        emit OperatorUpdated(address(0), operator_);
        emit GlobalPauseUpdated(true, msg.sender);
    }

    receive() external payable {}

    // -------------------------------------------------------------------------
    // ERC-165
    // -------------------------------------------------------------------------

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == INTERFACE_ID_ERC165 || interfaceId == INTERFACE_ID_ISPONSOR;
    }

    // -------------------------------------------------------------------------
    // Owner & Operator Vault Administration
    // -------------------------------------------------------------------------

    /// @notice Initiates a two-step ownership transfer; `newOwner` must call `acceptOwnership()`.
    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    /// @notice Completes a pending two-step ownership transfer.
    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert Unauthorized();
        address prev = owner;
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(prev, msg.sender);
    }

    function setOperator(address newOperator) external onlyOwner {
        if (newOperator == address(0)) revert ZeroAddress();
        address prev = operator;
        operator = newOperator;
        emit OperatorUpdated(prev, newOperator);
    }

    /// @notice Owner may pause or unpause globally; operator may only trigger emergency pause (`true`).
    /// @dev Unpausing requires no pending SponsorRegistry exit and `locked >= totalOutstandingWei + vaultFloorWei`.
    function setPaused(bool paused_) external {
        if (paused_) {
            if (msg.sender != owner && msg.sender != operator) revert Unauthorized();
        } else {
            if (msg.sender != owner) revert Unauthorized();
            _requireNoPendingExit();
            uint256 locked = registry.lockedBalanceOf(address(this));
            if (!_hasFloorHeadroom(locked, totalOutstandingWei, vaultFloorWei)) {
                revert InsufficientVaultBalance();
            }
        }
        paused = paused_;
        emit GlobalPauseUpdated(paused_, msg.sender);
    }

    /// @notice Sets the protected SponsorRegistry water-level floor `W`.
    /// @dev May be configured while `paused == true` before funding; while unpaused, enforces
    ///      `locked >= totalOutstandingWei + newFloorWei`.
    function setVaultFloor(uint256 newFloorWei) external onlyOwner {
        if (!paused) {
            uint256 locked = registry.lockedBalanceOf(address(this));
            if (!_hasFloorHeadroom(locked, totalOutstandingWei, newFloorWei)) {
                revert InsufficientVaultBalance();
            }
        }
        uint256 prev = vaultFloorWei;
        vaultFloorWei = newFloorWei;
        emit VaultFloorUpdated(prev, newFloorWei);
    }

    /// @notice Updates the SponsorRegistry gas price cap.
    /// @dev When unpaused, enforces `locked >= totalOutstandingWei + vaultFloorWei`.
    function setVaultMaxGasPrice(uint256 maxGasPriceWei) external onlyOwner {
        if (!paused) {
            uint256 locked = registry.lockedBalanceOf(address(this));
            if (!_hasFloorHeadroom(locked, totalOutstandingWei, vaultFloorWei)) {
                revert InsufficientVaultBalance();
            }
        }
        emit VaultMaxGasPriceUpdated(maxGasPriceWei);
        registry.setMaxGasPrice(maxGasPriceWei);
    }

    function fundAndLock() external payable onlyOwner {
        if (msg.value == 0) revert ZeroAmount();
        emit VaultFundedAndLocked(msg.sender, msg.value);
        registry.lockFor{value: msg.value}(address(this));
    }

    /// @notice Initiates a full SponsorRegistry vault exit under trusted-operator custody.
    /// @dev Atomically pauses sponsorship, increments `vaultGeneration` (clearing all prior-generation
    ///      tenant budgets), and resets `totalOutstandingWei = 0`. Any post-exit refund of unused
    ///      tenant deposits is settled off-chain by the trusted owner after `claimVaultExit` and `sweep`.
    function requestVaultExit() external onlyOwner {
        uint256 locked = registry.lockedBalanceOf(address(this));
        if (locked == 0) revert ZeroAmount();

        if (!paused) {
            paused = true;
            emit GlobalPauseUpdated(true, msg.sender);
        }
        uint64 nextGen = ++vaultGeneration;
        totalOutstandingWei = 0;

        emit VaultExitRequested(locked, nextGen);
        registry.withdraw(locked);
    }

    /// @notice Claims a matured SponsorRegistry withdrawal into this contract.
    function claimVaultExit() external onlyOwner {
        emit VaultExitClaimed();
        registry.claim();
    }

    /// @notice Sweeps native balance held directly by this contract (e.g., after `claimVaultExit`).
    /// @dev Trusted-operator custody: includes any swept tenant deposits for off-chain settlement.
    function sweep(address payable to, uint256 amountWei) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        if (amountWei == 0) revert ZeroAmount();
        emit VaultSwept(to, amountWei);
        (bool ok, ) = to.call{value: amountWei}("");
        if (!ok) revert TransferFailed();
    }

    // -------------------------------------------------------------------------
    // Tenant Lifecycle, Funding & Permissionless Sync
    // -------------------------------------------------------------------------

    function createTenant(
        bytes32 tenantId,
        address admin,
        uint8 numBuckets,
        uint64 maxGasLimit,
        uint256 maxFeePerGas,
        address voucherSigner
    ) external onlyOwner {
        if (tenantId == bytes32(0)) revert InvalidTenantId();
        if (tenants[tenantId].exists) revert TenantAlreadyExists();
        if (admin == address(0)) revert ZeroAddress();
        if (numBuckets < MIN_BUCKETS || numBuckets > MAX_BUCKETS) revert InvalidBucketCount();
        if (maxGasLimit == 0 || maxFeePerGas == 0 || maxFeePerGas > type(uint128).max) revert InvalidCap();

        tenants[tenantId] = TenantConfig({
            exists: true,
            paused: false,
            numBuckets: numBuckets,
            admin: admin,
            voucherSigner: voucherSigner,
            epoch: 1,
            maxGasLimit: maxGasLimit,
            maxFeePerGas: maxFeePerGas
        });

        emit TenantCreated(tenantId, admin, numBuckets, maxGasLimit, maxFeePerGas, voucherSigner);
    }

    /// @notice Forwards native funds to SponsorRegistry and credits the tenant's unallocated budget.
    /// @dev Reverts if a SponsorRegistry vault exit is pending. Deposited funds enter the shared
    ///      registry lock under trusted-operator exit custody (see contract NatSpec).
    function fundTenant(bytes32 tenantId) external payable {
        if (!tenants[tenantId].exists) revert TenantDoesNotExist();
        if (msg.value == 0) revert ZeroAmount();
        _requireNoPendingExit();

        totalOutstandingWei += msg.value;
        _tenantUnallocatedWei[vaultGeneration][tenantId] += msg.value;
        emit TenantFunded(tenantId, msg.sender, msg.value);

        registry.lockFor{value: msg.value}(address(this));
    }

    /// @notice Credits a tenant from unlocked headroom above `vaultFloorWei`, enforcing global solvency.
    /// @dev Reverts if a vault exit is pending or `locked < totalOutstandingWei + amountWei + vaultFloorWei`.
    function creditTenantFromVault(bytes32 tenantId, uint256 amountWei) external onlyOwner {
        if (!tenants[tenantId].exists) revert TenantDoesNotExist();
        if (amountWei == 0) revert ZeroAmount();
        _requireNoPendingExit();

        uint256 locked = registry.lockedBalanceOf(address(this));
        if (locked < vaultFloorWei) revert InsufficientVaultBalance();
        uint256 spendable = locked - vaultFloorWei;
        if (spendable < totalOutstandingWei || amountWei > spendable - totalOutstandingWei) {
            revert InsufficientVaultBalance();
        }

        totalOutstandingWei += amountWei;
        _tenantUnallocatedWei[vaultGeneration][tenantId] += amountWei;

        emit TenantCreditedFromVault(tenantId, amountWei);
    }

    /// @notice Permissionlessly reconciles `willPay` spending into `totalOutstandingWei`.
    /// @dev Reads `synced - current` for each sender/bucket in the current `vaultGeneration`, updates
    ///      the synced snapshot to `current`, and decrements `totalOutstandingWei` by total consumed wei.
    function sync(
        bytes32 tenantId,
        address[] calldata senders,
        uint8[] calldata buckets
    ) external returns (uint256 consumedWei) {
        TenantConfig storage tenant = tenants[tenantId];
        if (!tenant.exists) revert TenantDoesNotExist();

        uint64 gen = vaultGeneration;
        consumedWei = _syncSenders(gen, tenantId, senders) + _syncBuckets(gen, tenantId, tenant.numBuckets, buckets);

        if (consumedWei > 0) {
            totalOutstandingWei -= consumedWei;
            emit BudgetSynced(tenantId, consumedWei, totalOutstandingWei);
        }
    }

    function _syncSenders(
        uint64 gen,
        bytes32 tenantId,
        address[] calldata senders
    ) internal returns (uint256 consumedWei) {
        uint256 len = senders.length;
        for (uint256 i = 0; i < len; ) {
            address s = senders[i];
            uint256 current = _senderBudgetWei[gen][tenantId][s];
            uint256 synced = _syncedSenderBudget[gen][tenantId][s];
            if (synced > current) {
                consumedWei += (synced - current);
                _syncedSenderBudget[gen][tenantId][s] = current;
            }
            unchecked {
                ++i;
            }
        }
    }

    function _syncBuckets(
        uint64 gen,
        bytes32 tenantId,
        uint8 numBuckets,
        uint8[] calldata buckets
    ) internal returns (uint256 consumedWei) {
        uint256 len = buckets.length;
        for (uint256 i = 0; i < len; ) {
            uint8 b = buckets[i];
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (b >= numBuckets) revert InvalidBucketIndex();
            uint256 current = _bucketBudgetWei[gen][tenantId][b];
            uint256 synced = _syncedBucketBudget[gen][tenantId][b];
            if (synced > current) {
                consumedWei += (synced - current);
                _syncedBucketBudget[gen][tenantId][b] = current;
            }
            unchecked {
                ++i;
            }
        }
    }

    // -------------------------------------------------------------------------
    // Tenant Administration (Scoped Strictly to `tenantId`)
    // -------------------------------------------------------------------------

    function setTenantAdmin(bytes32 tenantId, address newAdmin) external onlyTenantAdmin(tenantId) {
        if (newAdmin == address(0)) revert ZeroAddress();
        address prev = tenants[tenantId].admin;
        tenants[tenantId].admin = newAdmin;
        emit TenantAdminUpdated(tenantId, prev, newAdmin);
    }

    function setTenantPaused(bytes32 tenantId, bool paused_) external onlyTenantAdmin(tenantId) {
        tenants[tenantId].paused = paused_;
        emit TenantPauseUpdated(tenantId, paused_);
    }

    function setTenantCaps(
        bytes32 tenantId,
        uint64 maxGasLimit,
        uint256 maxFeePerGas
    ) external onlyTenantAdmin(tenantId) {
        if (maxGasLimit == 0 || maxFeePerGas == 0 || maxFeePerGas > type(uint128).max) revert InvalidCap();
        TenantConfig storage tenant = tenants[tenantId];
        tenant.maxGasLimit = maxGasLimit;
        tenant.maxFeePerGas = maxFeePerGas;
        emit TenantCapsUpdated(tenantId, maxGasLimit, maxFeePerGas);
    }

    function setAllowedTargetSelector(
        bytes32 tenantId,
        address target,
        bytes4 selector,
        bool allowed
    ) external onlyTenantAdmin(tenantId) {
        if (target == address(0)) revert ZeroAddress();
        bool current = allowedTargetSelector[tenantId][target][selector];
        if (current != allowed) {
            allowedTargetSelector[tenantId][target][selector] = allowed;
            if (allowed) {
                allowedTargetSelectorCount[tenantId][target] += 1;
            } else {
                allowedTargetSelectorCount[tenantId][target] -= 1;
            }
        }
        emit TenantTargetSelectorUpdated(tenantId, target, selector, allowed);
    }

    /// @notice Updates the tenant's Mode 0x01 voucher signer and increments `tenant.epoch`
    ///         so any unused vouchers from prior signers cannot be revived by rotating back.
    function setVoucherSigner(bytes32 tenantId, address signer) external onlyTenantAdmin(tenantId) {
        TenantConfig storage tenant = tenants[tenantId];
        tenant.voucherSigner = signer;
        uint64 nextEpoch = ++tenant.epoch;
        emit TenantVoucherSignerUpdated(tenantId, signer);
        emit TenantEpochBumped(tenantId, nextEpoch);
    }

    function bumpTenantEpoch(bytes32 tenantId) external onlyTenantAdmin(tenantId) {
        uint64 nextEpoch = ++tenants[tenantId].epoch;
        emit TenantEpochBumped(tenantId, nextEpoch);
    }

    function allocateSenderBudget(
        bytes32 tenantId,
        address sender,
        uint256 amountWei
    ) external onlyTenantAdmin(tenantId) {
        if (sender == address(0)) revert ZeroAddress();
        if (amountWei == 0) revert ZeroAmount();

        uint64 gen = vaultGeneration;
        uint256 unallocated = _tenantUnallocatedWei[gen][tenantId];
        if (unallocated < amountWei) revert InsufficientUnallocatedBudget();

        uint256 current = _senderBudgetWei[gen][tenantId][sender];
        uint256 synced = _syncedSenderBudget[gen][tenantId][sender];
        if (synced > current) {
            uint256 consumed = synced - current;
            totalOutstandingWei -= consumed;
            emit BudgetSynced(tenantId, consumed, totalOutstandingWei);
        }

        _tenantUnallocatedWei[gen][tenantId] = unallocated - amountWei;
        uint256 newBudget = current + amountWei;
        _senderBudgetWei[gen][tenantId][sender] = newBudget;
        _syncedSenderBudget[gen][tenantId][sender] = newBudget;

        emit SenderBudgetAllocated(tenantId, sender, amountWei, newBudget);
    }

    function revokeSenderBudget(
        bytes32 tenantId,
        address sender,
        uint256 amountWei
    ) external onlyTenantAdmin(tenantId) {
        if (sender == address(0)) revert ZeroAddress();
        if (amountWei == 0) revert ZeroAmount();

        uint64 gen = vaultGeneration;
        uint256 current = _senderBudgetWei[gen][tenantId][sender];
        if (current < amountWei) revert InsufficientSenderBudget();

        // Sync any `willPay` spending before mutating live + synced balances.
        uint256 synced = _syncedSenderBudget[gen][tenantId][sender];
        if (synced > current) {
            uint256 consumed = synced - current;
            totalOutstandingWei -= consumed;
            emit BudgetSynced(tenantId, consumed, totalOutstandingWei);
        }

        uint256 newBudget = current - amountWei;
        _senderBudgetWei[gen][tenantId][sender] = newBudget;
        _syncedSenderBudget[gen][tenantId][sender] = newBudget;
        _tenantUnallocatedWei[gen][tenantId] += amountWei;

        emit SenderBudgetRevoked(tenantId, sender, amountWei, newBudget);
    }

    /// @notice Distributes `totalAmountWei` evenly across all `0..numBuckets-1` buckets for `tenantId`.
    function fundBuckets(bytes32 tenantId, uint256 totalAmountWei) external onlyTenantAdmin(tenantId) {
        if (totalAmountWei == 0) revert ZeroAmount();

        uint64 gen = vaultGeneration;
        uint256 unallocated = _tenantUnallocatedWei[gen][tenantId];
        if (unallocated < totalAmountWei) revert InsufficientUnallocatedBudget();

        _tenantUnallocatedWei[gen][tenantId] = unallocated - totalAmountWei;

        uint8 n = tenants[tenantId].numBuckets;
        uint256 base = totalAmountWei / n;
        uint256 rem = totalAmountWei % n;
        uint256 totalConsumed = 0;

        for (uint8 i = 0; i < n; ) {
            uint256 share = base + (i < rem ? 1 : 0);
            if (share > 0) {
                totalConsumed += _syncAndFundBucket(gen, tenantId, i, share);
            }
            unchecked {
                ++i;
            }
        }

        if (totalConsumed > 0) {
            totalOutstandingWei -= totalConsumed;
            emit BudgetSynced(tenantId, totalConsumed, totalOutstandingWei);
        }

        emit BucketsFunded(tenantId, totalAmountWei);
    }

    /// @notice Funds specific bucket indices for `tenantId` from `tenantUnallocatedWei`.
    function fundBuckets(
        bytes32 tenantId,
        uint8[] calldata buckets,
        uint256[] calldata amountsWei
    ) external onlyTenantAdmin(tenantId) {
        uint256 len = buckets.length;
        if (len == 0) revert ZeroAmount();
        if (len != amountsWei.length) revert ArrayLengthMismatch();

        uint256 total = _validateAndSumBucketAmounts(tenants[tenantId].numBuckets, buckets, amountsWei);

        uint64 gen = vaultGeneration;
        uint256 unallocated = _tenantUnallocatedWei[gen][tenantId];
        if (unallocated < total) revert InsufficientUnallocatedBudget();
        _tenantUnallocatedWei[gen][tenantId] = unallocated - total;

        uint256 totalConsumed = 0;
        for (uint256 i = 0; i < len; ) {
            totalConsumed += _syncAndFundBucket(gen, tenantId, buckets[i], amountsWei[i]);
            unchecked {
                ++i;
            }
        }

        if (totalConsumed > 0) {
            totalOutstandingWei -= totalConsumed;
            emit BudgetSynced(tenantId, totalConsumed, totalOutstandingWei);
        }

        emit BucketsFunded(tenantId, total);
    }

    /// @notice Syncs and returns budget from specific buckets back to `tenantUnallocatedWei`.
    function defundBuckets(
        bytes32 tenantId,
        uint8[] calldata buckets,
        uint256[] calldata amountsWei
    ) external onlyTenantAdmin(tenantId) {
        uint256 len = buckets.length;
        if (len == 0) revert ZeroAmount();
        if (len != amountsWei.length) revert ArrayLengthMismatch();

        uint256 totalReturned = _validateAndSumBucketAmounts(tenants[tenantId].numBuckets, buckets, amountsWei);

        uint64 gen = vaultGeneration;
        uint256 totalConsumed = 0;
        for (uint256 i = 0; i < len; ) {
            totalConsumed += _syncAndDefundBucket(gen, tenantId, buckets[i], amountsWei[i]);
            unchecked {
                ++i;
            }
        }

        if (totalConsumed > 0) {
            totalOutstandingWei -= totalConsumed;
            emit BudgetSynced(tenantId, totalConsumed, totalOutstandingWei);
        }
        _tenantUnallocatedWei[gen][tenantId] += totalReturned;

        emit BucketsDefunded(tenantId, totalReturned);
    }

    function _validateAndSumBucketAmounts(
        uint8 numBuckets,
        uint8[] calldata buckets,
        uint256[] calldata amountsWei
    ) internal pure returns (uint256 total) {
        uint256 len = buckets.length;
        for (uint256 i = 0; i < len; ) {
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (buckets[i] >= numBuckets) revert InvalidBucketIndex();
            uint256 amt = amountsWei[i];
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (amt == 0) revert ZeroAmount();
            total += amt;
            unchecked {
                ++i;
            }
        }
    }

    function _syncAndFundBucket(
        uint64 gen,
        bytes32 tenantId,
        uint8 bucket,
        uint256 amountWei
    ) internal returns (uint256 consumed) {
        uint256 current = _bucketBudgetWei[gen][tenantId][bucket];
        uint256 synced = _syncedBucketBudget[gen][tenantId][bucket];
        if (synced > current) {
            consumed = synced - current;
        }
        uint256 newBudget = current + amountWei;
        _bucketBudgetWei[gen][tenantId][bucket] = newBudget;
        _syncedBucketBudget[gen][tenantId][bucket] = newBudget;
    }

    function _syncAndDefundBucket(
        uint64 gen,
        bytes32 tenantId,
        uint8 bucket,
        uint256 amountWei
    ) internal returns (uint256 consumed) {
        uint256 current = _bucketBudgetWei[gen][tenantId][bucket];
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (current < amountWei) revert InsufficientBucketBudget();
        uint256 synced = _syncedBucketBudget[gen][tenantId][bucket];
        if (synced > current) {
            consumed = synced - current;
        }
        uint256 newBudget = current - amountWei;
        _bucketBudgetWei[gen][tenantId][bucket] = newBudget;
        _syncedBucketBudget[gen][tenantId][bucket] = newBudget;
    }

    // -------------------------------------------------------------------------
    // Native 0x53 Sponsorship Entry Point (Deterministic, Zero Shared Writes)
    // -------------------------------------------------------------------------

    /// @inheritdoc ISponsor
    function willPay(PaymentContext calldata ctx) external returns (bool) {
        if (ctx.sender != msg.sender) {
            return false;
        }

        EvalResult memory res = _evaluate(ctx, msg.sender);
        if (res.decision != Decision.Approved) {
            return false;
        }

        if (res.mode == MODE_PER_SENDER) {
            // Exactly 1 storage slot written: _senderBudgetWei[gen][tenantId][msg.sender]
            _senderBudgetWei[res.generation][res.tenantId][msg.sender] = res.remainingWei;
        } else {
            // Exactly 2 storage slots written: _bucketBudgetWei[gen][tenantId][bucket] + usedVoucher[tenantId][digest]
            _bucketBudgetWei[res.generation][res.tenantId][res.bucket] = res.remainingWei;
            usedVoucher[res.tenantId][res.digest] = true;
        }

        emit TenantQuotaReserved(
            res.tenantId,
            msg.sender,
            ctx.nonce,
            res.mode,
            res.reserveWei,
            res.remainingWei
        );

        return true;
    }

    /// @notice Read-only preflight preview mirroring `willPay` without mutating state.
    function checkPayment(PaymentContext calldata ctx)
        external
        view
        returns (Decision decision, uint256 reserveWei, uint256 remainingWei)
    {
        EvalResult memory res = _evaluate(ctx, ctx.sender);
        return (res.decision, res.reserveWei, res.remainingWei);
    }

    // -------------------------------------------------------------------------
    // Standard Views & EIP-712 Helpers
    // -------------------------------------------------------------------------

    function lockedBalance() external view returns (uint256) {
        return registry.lockedBalanceOf(address(this));
    }

    function vaultStatus()
        external
        view
        returns (
            uint256 lockedWei,
            uint256 maxGasPriceWei,
            uint256 pendingWithdrawWei,
            uint256 withdrawReadyBlock,
            bool isPaused
        )
    {
        lockedWei = registry.lockedBalanceOf(address(this));
        maxGasPriceWei = registry.maxGasPriceOf(address(this));
        (pendingWithdrawWei, withdrawReadyBlock) = registry.withdrawalOf(address(this));
        isPaused = paused;
    }

    function tenantUnallocatedWei(bytes32 tenantId) external view returns (uint256) {
        return _tenantUnallocatedWei[vaultGeneration][tenantId];
    }

    function senderBudgetWei(bytes32 tenantId, address sender) external view returns (uint256) {
        return _senderBudgetWei[vaultGeneration][tenantId][sender];
    }

    function bucketBudgetWei(bytes32 tenantId, uint8 bucket) external view returns (uint256) {
        return _bucketBudgetWei[vaultGeneration][tenantId][bucket];
    }

    function syncedSenderBudget(bytes32 tenantId, address sender) external view returns (uint256) {
        return _syncedSenderBudget[vaultGeneration][tenantId][sender];
    }

    function syncedBucketBudget(bytes32 tenantId, uint8 bucket) external view returns (uint256) {
        return _syncedBucketBudget[vaultGeneration][tenantId][bucket];
    }

    function remainingSenderBudgetWei(bytes32 tenantId, address sender) external view returns (uint256) {
        return _senderBudgetWei[vaultGeneration][tenantId][sender];
    }

    function remainingBucketBudgetWei(bytes32 tenantId, uint8 bucket) external view returns (uint256) {
        return _bucketBudgetWei[vaultGeneration][tenantId][bucket];
    }

    function bucketOf(bytes32 tenantId, address sender) external view returns (uint8) {
        TenantConfig storage tenant = tenants[tenantId];
        if (!tenant.exists) revert TenantDoesNotExist();
        // casting to 'uint8' is safe because tenant.numBuckets <= MAX_BUCKETS (64)
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint8(uint160(sender) % tenant.numBuckets);
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == INITIAL_CHAIN_ID ? INITIAL_DOMAIN_SEPARATOR : _computeDomainSeparator();
    }

    function voucherDigest(
        bytes32 tenantId,
        address sender,
        address target,
        bytes4 selector,
        uint64 maxGasLimit,
        uint128 maxFeePerGas,
        uint64 epoch,
        bytes32 salt
    ) external view returns (bytes32) {
        return _voucherDigest(tenantId, sender, target, selector, maxGasLimit, maxFeePerGas, epoch, salt);
    }

    // -------------------------------------------------------------------------
    // Internal Solvency & Exit Helpers (Admin Paths Only)
    // -------------------------------------------------------------------------

    function _requireNoPendingExit() internal view {
        // forge-lint: disable-next-line(unused-return)
        (uint256 pending, ) = registry.withdrawalOf(address(this));
        if (pending != 0) revert VaultExitPending();
    }

    function _hasFloorHeadroom(
        uint256 locked,
        uint256 outstanding,
        uint256 floor
    ) internal pure returns (bool) {
        return locked >= floor && locked - floor >= outstanding;
    }

    // -------------------------------------------------------------------------
    // Internal Pure/View Policy Evaluation (No External Calls; No timestamp/number/blockhash/basefee)
    // -------------------------------------------------------------------------

    /// @dev Strictly deterministic: performs zero external calls and reads no non-deterministic
    ///      block variables (`block.timestamp`, `block.number`, `blockhash`, `block.basefee`).
    ///      Only `block.chainid` is read for chain-ID and EIP-712 domain binding.
    function _evaluate(PaymentContext calldata ctx, address expectedSender)
        internal
        view
        returns (EvalResult memory res)
    {
        if (ctx.sender == address(0) || ctx.sender != expectedSender) {
            res.decision = Decision.SenderMismatch;
            return res;
        }
        if (paused) {
            res.decision = Decision.GlobalPaused;
            return res;
        }
        if (ctx.chainId != block.chainid) {
            res.decision = Decision.WrongChain;
            return res;
        }
        if (ctx.calls.length != 1) {
            res.decision = Decision.NotSingleCall;
            return res;
        }

        Call calldata call0 = ctx.calls[0];
        if (call0.value != 0) {
            res.decision = Decision.NonZeroValue;
            return res;
        }
        if (call0.data.length < 4) {
            res.decision = Decision.WrongSelector;
            return res;
        }

        uint8 mode;
        bytes32 tenantId;
        {
            bytes calldata payerData = ctx.payerData;
            uint256 pdLen = payerData.length;
            if (pdLen == 0) {
                res.decision = Decision.InvalidPayerData;
                return res;
            }

            mode = uint8(payerData[0]);
            if (mode == MODE_PER_SENDER) {
                if (pdLen != PAYER_DATA_LEN_PER_SENDER) {
                    res.decision = Decision.InvalidPayerData;
                    return res;
                }
            } else if (mode == MODE_VOUCHER) {
                if (pdLen != PAYER_DATA_LEN_VOUCHER) {
                    res.decision = Decision.InvalidPayerData;
                    return res;
                }
            } else {
                res.decision = Decision.InvalidPayerData;
                return res;
            }
            tenantId = bytes32(payerData[1:33]);
        }
        TenantConfig storage tenant = tenants[tenantId];
        if (!tenant.exists) {
            res.decision = Decision.TenantNotFound;
            return res;
        }
        if (tenant.paused) {
            res.decision = Decision.TenantPaused;
            return res;
        }

        address target = call0.to;
        bytes4 selector = bytes4(call0.data[0:4]);
        if (allowedTargetSelectorCount[tenantId][target] == 0) {
            res.decision = Decision.WrongTarget;
            return res;
        }
        if (!allowedTargetSelector[tenantId][target][selector]) {
            res.decision = Decision.WrongSelector;
            return res;
        }

        if (ctx.gasLimit == 0 || ctx.maxFeePerGas == 0) {
            res.decision = Decision.ZeroReservation;
            return res;
        }
        if (ctx.gasLimit > tenant.maxGasLimit) {
            res.decision = Decision.GasLimitTooHigh;
            return res;
        }
        if (ctx.maxFeePerGas > tenant.maxFeePerGas) {
            res.decision = Decision.GasPriceTooHigh;
            return res;
        }

        // Safe from overflow: ctx.gasLimit <= uint64.max and tenant.maxFeePerGas <= uint128.max.
        uint256 reserveWei = uint256(ctx.gasLimit) * ctx.maxFeePerGas;
        uint64 gen = vaultGeneration;

        res.mode = mode;
        res.generation = gen;
        res.tenantId = tenantId;
        res.reserveWei = reserveWei;

        if (mode == MODE_PER_SENDER) {
            uint256 budget = _senderBudgetWei[gen][tenantId][ctx.sender];
            if (budget < reserveWei) {
                res.decision = Decision.InsufficientBudget;
                res.remainingWei = budget;
                return res;
            }
            res.decision = Decision.Approved;
            res.remainingWei = budget - reserveWei;
            return res;
        }

        // Mode 0x01: Sharded EIP-712 Voucher
        _evaluateVoucher(ctx, tenant, target, selector, res);
        return res;
    }

    function _evaluateVoucher(
        PaymentContext calldata ctx,
        TenantConfig storage tenant,
        address target,
        bytes4 selector,
        EvalResult memory res
    ) internal view {
        address signer = tenant.voucherSigner;
        if (signer == address(0)) {
            res.decision = Decision.VoucherDisabled;
            return;
        }

        bytes calldata payerData = ctx.payerData;
        uint64 epoch = uint64(bytes8(payerData[33:41]));
        if (epoch != tenant.epoch) {
            res.decision = Decision.WrongEpoch;
            return;
        }

        uint64 voucherMaxGasLimit = uint64(bytes8(payerData[41:49]));
        if (ctx.gasLimit > voucherMaxGasLimit) {
            res.decision = Decision.GasLimitTooHigh;
            return;
        }

        uint128 voucherMaxFeePerGas = uint128(bytes16(payerData[49:65]));
        if (ctx.maxFeePerGas > uint256(voucherMaxFeePerGas)) {
            res.decision = Decision.GasPriceTooHigh;
            return;
        }

        bytes32 digest = _voucherDigest(
            res.tenantId,
            ctx.sender,
            target,
            selector,
            voucherMaxGasLimit,
            voucherMaxFeePerGas,
            epoch,
            bytes32(payerData[65:97])
        );

        if (usedVoucher[res.tenantId][digest]) {
            res.decision = Decision.VoucherUsed;
            return;
        }

        if (!_verifyVoucherSig(digest, signer, payerData)) {
            res.decision = Decision.InvalidSignature;
            return;
        }

        // casting to 'uint8' is safe because tenant.numBuckets <= MAX_BUCKETS (64)
        // forge-lint: disable-next-line(unsafe-typecast)
        uint8 bucket = uint8(uint160(ctx.sender) % tenant.numBuckets);
        uint256 bucketBudget = _bucketBudgetWei[res.generation][res.tenantId][bucket];
        if (bucketBudget < res.reserveWei) {
            res.decision = Decision.InsufficientBudget;
            res.remainingWei = bucketBudget;
            return;
        }

        res.decision = Decision.Approved;
        res.bucket = bucket;
        res.digest = digest;
        res.remainingWei = bucketBudget - res.reserveWei;
    }

    function _verifyVoucherSig(
        bytes32 digest,
        address expectedSigner,
        bytes calldata payerData
    ) internal pure returns (bool) {
        bytes32 r = bytes32(payerData[97:129]);
        bytes32 s = bytes32(payerData[129:161]);
        uint8 v = uint8(payerData[161]);

        if (uint256(s) > SECP256K1N_HALF || (v != 27 && v != 28)) {
            return false;
        }

        address recovered = ecrecover(digest, v, r, s);
        return recovered != address(0) && recovered == expectedSigner;
    }

    function _computeDomainSeparator() internal view returns (bytes32) {
        return keccak256(
            abi.encode(EIP712_DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this))
        );
    }

    function _voucherDigest(
        bytes32 tenantId,
        address sender,
        address target,
        bytes4 selector,
        uint64 maxGasLimit,
        uint128 maxFeePerGas,
        uint64 epoch,
        bytes32 salt
    ) internal view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                VOUCHER_TYPEHASH,
                tenantId,
                sender,
                target,
                selector,
                maxGasLimit,
                maxFeePerGas,
                epoch,
                salt
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }
}
