// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, euint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {IERC7984Receiver} from "@openzeppelin/confidential-contracts/interfaces/IERC7984Receiver.sol";
import {ConfidentialBNB, ConfidentialToken, ConfidentialTokenDeployer, IWBNB} from "./ConfidentialToken.sol";
import {IPortal, IPortalTypes} from "src/flap/IPortal.sol";
import {ILauncherDescription} from "src/flap/ILauncher.sol";
import {IStrategy} from "src/flap/IStrategy.sol";
import {Distribution, DistributionTarget} from "src/flap/Distribution.sol";
import {LaunchExtensionHelper} from "src/flap/LaunchExtensionHelper.sol";
import {LauncherFactoryBase} from "src/flap/LauncherFactoryBase.sol";
import {LauncherDataSchema, FieldDescriptor} from "src/flap/IVaultSchemas.sol";

struct SealedConfig {
    string name;
    string symbol;
    string meta;
    bytes32 salt; // mined so the token address ends in 0x7777, as Flap requires
    uint64 softCap; // in cBNB units (0.000001 BNB); below this everyone is refunded
    uint64 walletCap; // most one address can put in
    uint32 minBuyers; // fewer than this and the total is never opened
    uint32 duration; // seconds
}

/// @title Sealed pool launch: a Flap Pool Launch where nobody sees the demand until it is over
/// @notice Buyers put in confidential BNB. Each amount and the running total stay encrypted. When the round ends only the
/// total is opened; the whole pool then launches the token on Flap in one step, and buyers split half of the supply by
/// what they paid, at one price. Shares and refunds are paid in encrypted form too.
/// @dev Public: who joined and when, how many, the final total. No owner, no upgrade, no way to take a failed round's money.
contract SealedPoolLauncher is ILauncherDescription, IStrategy, IERC7984Receiver {
    using SafeERC20 for IERC20;

    enum Phase { Open, Closing, Funded, Launched, Failed }

    uint256 public constant TOTAL_SUPPLY = 1_000_000 ether;
    uint256 public constant BUYERS_TOKEN = TOTAL_SUPPLY / 2;
    /// @notice A funded round that hasn't launched by then gives the money back.
    uint48 public constant LAUNCH_WINDOW = 3 days;

    address public immutable hub;
    ConfidentialBNB public immutable cBNB;
    ConfidentialTokenDeployer public immutable deployer;

    address public creator;
    SealedConfig private _config;
    uint48 public endsAt;
    uint48 public fundedAt;
    Phase public phase;
    uint32 public buyers;
    uint64 public totalRaised;
    bytes32 public unwrapId;
    address public token;
    address public pool;
    /// @notice The encrypted form of the launched token, in which buyers are paid. Anyone can turn theirs into the plain token.
    ConfidentialToken public cToken;
    uint64 private _shareUnits;
    bool private _launching;
    euint64 private _total;
    mapping(address => euint64) private _paid;
    mapping(address => bool) public joined;
    mapping(address => bool) public claimed;

    event Joined(address indexed buyer);
    event Closing(bytes32 totalHandle);
    event Funded(uint64 totalRaised);
    event Launched(address indexed token, address indexed pool, uint256 poolQuote);
    event Failed(uint64 totalRaised);
    event Claimed(address indexed buyer, bool refunded);

    error BadConfig();
    error AlreadySetUp();
    error WrongToken();
    error WrongPhase();
    error NotOver();
    error Over();
    error NothingToClaim();
    error OnlyPortal();
    error OnlyWBNB();

    constructor(address hub_, ConfidentialBNB cBNB_, ConfidentialTokenDeployer deployer_) {
        (hub, cBNB, deployer) = (hub_, cBNB_, deployer_);
        creator = address(1); // the shared code itself can never run a round
    }

    /// @dev Called by the factory in the transaction that makes this contract. The salt is locked from here because Flap
    /// only lets the locker launch with it.
    function initialize(address creator_, SealedConfig calldata c) external payable {
        if (creator != address(0)) revert AlreadySetUp();
        uint256 fee = IPortal(hub).SALT_LOCK_FEE();
        if (creator_ == address(0) || c.salt == 0 || c.softCap == 0 || c.walletCap == 0 || c.minBuyers < 2 || c.duration == 0 || msg.value != fee) revert BadConfig();
        FHE.setCoprocessor(ZamaConfig.getCoprocessorConfig());
        (creator, _config, endsAt) = (creator_, c, uint48(block.timestamp) + c.duration);
        IPortal(hub).lockSalt{value: fee}(c.salt, uint8(IPortalTypes.LaunchKind.DIRECT_V2_POOL_TAX));
    }

    // ---------- the round ----------

    /// @notice Joining: call cBNB.confidentialTransferAndCall(thisContract, encryptedAmount, proof, "").
    /// @dev Answering false sends the payment back whole. The chain can't tell that from an accepted one; the buyer can.
    function onConfidentialTransferReceived(address, address from, euint64 amount, bytes calldata) external returns (ebool ok) {
        if (msg.sender != address(cBNB)) revert WrongToken();
        if (block.timestamp >= endsAt) revert Over();
        ok = FHE.le(FHE.add(FHE.asEuint128(_paid[from]), FHE.asEuint128(amount)), uint128(_config.walletCap)); // 128 bits: can't wrap around
        euint64 accepted = FHE.select(ok, amount, FHE.asEuint64(0));
        _paid[from] = FHE.add(_paid[from], accepted);
        _total = FHE.add(_total, accepted);
        FHE.allowThis(_paid[from]);
        FHE.allow(_paid[from], from);
        FHE.allowThis(_total);
        FHE.allowTransient(ok, msg.sender);
        if (!joined[from]) {
            joined[from] = true;
            buyers++;
            emit Joined(from);
        }
    }

    /// @notice After the end, anyone can ask for the total to be opened. With too few buyers the round fails without opening it.
    function close() external {
        if (phase != Phase.Open) revert WrongPhase();
        if (block.timestamp < endsAt) revert NotOver();
        if (buyers < _config.minBuyers) return _fail();
        phase = Phase.Closing;
        FHE.allowTransient(_total, address(cBNB));
        // turning the pool into plain BNB opens exactly one number, the total, so one signed opening does both jobs
        unwrapId = cBNB.unwrap(address(this), address(this), _total);
        emit Closing(unwrapId);
    }

    /// @notice Anyone can bring the opened total; it only counts with the key network's signatures over it.
    function settle(uint64 clearTotal, bytes calldata proof) external {
        if (phase != Phase.Closing) revert WrongPhase();
        if (cBNB.unwrapRequester(unwrapId) != address(0)) {
            cBNB.finalizeUnwrap(unwrapId, clearTotal, proof);
        } else {
            // someone already finished the unwrapping directly: the money is here, only the number has to be proven
            bytes32[] memory handles = new bytes32[](1);
            handles[0] = unwrapId;
            FHE.checkSignatures(handles, abi.encode(clearTotal), proof);
        }
        totalRaised = clearTotal;
        if (clearTotal >= _config.softCap) {
            (phase, fundedAt) = (Phase.Funded, uint48(block.timestamp));
            emit Funded(clearTotal);
        } else {
            _rewrap();
        }
    }

    /// @notice Launches the token on Flap with the whole pool. Anyone can call it.
    function launch() external {
        if (phase != Phase.Funded) revert WrongPhase();
        phase = Phase.Launched;
        uint256 quote = uint256(totalRaised) * cBNB.rate();
        IWBNB(cBNB.underlying()).withdraw(quote);
        Distribution memory dist = Distribution(DistributionTarget.EXPLICIT, address(this), uint128(BUYERS_TOKEN), "");
        IPortalTypes.CreatorBuyParams memory noBuy;
        _launching = true;
        (token, pool) = IPortal(hub).launchTaxTokenV2{value: quote}(_params(quote), dist, noBuy);
        _launching = false;
        cToken = deployer.deploy(IERC20(token), string.concat("Confidential ", _config.name), string.concat("c", _config.symbol));
        IERC20(token).forceApprove(address(cToken), BUYERS_TOKEN);
        cToken.wrap(address(this), BUYERS_TOKEN);
        _shareUnits = uint64(BUYERS_TOKEN / cToken.rate());
        emit Launched(token, pool, quote);
    }

    /// @dev Flap calls this inside launch() to hand over the buyers' half.
    function initializeDistribution(address token_, uint256 amount, bytes calldata, bytes32) external {
        if (msg.sender != hub || !_launching || amount != BUYERS_TOKEN) revert OnlyPortal();
        IERC20(token_).safeTransferFrom(msg.sender, address(this), amount);
        emit FlapDistributionInitialized(token_, amount);
    }

    /// @notice The way out if a funded round can't launch: after the window, everyone can take their money back.
    function expire() external {
        if (phase != Phase.Funded) revert WrongPhase();
        if (block.timestamp < uint256(fundedAt) + LAUNCH_WINDOW) revert NotOver();
        _rewrap();
    }

    /// @notice Sends a buyer their share, or their money back if the round failed. Anyone can call it for them.
    function claim(address buyer) external {
        if (phase != Phase.Launched && phase != Phase.Failed) revert WrongPhase();
        if (!joined[buyer] || claimed[buyer]) revert NothingToClaim();
        claimed[buyer] = true;
        bool refund = phase == Phase.Failed;
        if (refund) {
            FHE.allowTransient(_paid[buyer], address(cBNB));
            cBNB.confidentialTransfer(buyer, _paid[buyer]);
        } else {
            euint64 share = FHE.asEuint64(FHE.div(FHE.mul(FHE.asEuint128(_paid[buyer]), uint128(_shareUnits)), uint128(totalRaised)));
            FHE.allowTransient(share, address(cToken));
            cToken.confidentialTransfer(buyer, share);
        }
        emit Claimed(buyer, refund);
    }

    /// @dev Turns the plain BNB back into the encrypted kind, so refunds don't show who had paid what.
    function _rewrap() private {
        uint256 amount = uint256(totalRaised) * cBNB.rate();
        if (amount > 0) {
            IERC20(cBNB.underlying()).forceApprove(address(cBNB), amount);
            cBNB.wrap(address(this), amount);
        }
        _fail();
    }

    function _fail() private {
        phase = Phase.Failed;
        emit Failed(totalRaised);
    }

    // ---------- views ----------

    /// @notice What a buyer has in the round, encrypted. Only that buyer can decrypt it.
    function paidBy(address buyer) external view returns (euint64) {
        return _paid[buyer];
    }

    /// @notice The encrypted running total. Nobody can decrypt it before the round is over.
    function sealedTotal() external view returns (euint64) {
        return _total;
    }

    function config() external view returns (SealedConfig memory) {
        return _config;
    }

    /// @notice Flap's v1 description. targetRaise is the soft cap: the real total isn't known to anyone while the round runs.
    function description() external view returns (string memory) {
        string memory head = string.concat(
            '{"v":1,"name":"', Strings.escapeJSON(_config.name), '","symbol":"', Strings.escapeJSON(_config.symbol),
            '","quoteToken":"', Strings.toHexString(address(0)), '","targetRaise":"', Strings.toString(uint256(_config.softCap) * 1e12)
        );
        return string.concat(
            head, '","poolTokenRatio":"500000000000000000","titleZh":"', unicode"密封募资发射", '","titleEn":"Sealed pool launch","summaryZh":"',
            unicode"每笔出资和总额在募资结束前全程加密。结束后只公开总额，所有人以同一价格按出资比例领取 50% 的代币；未达到下限则私密退款。",
            '","summaryEn":"Every contribution and the running total stay encrypted until the round ends. Then only the total opens, everyone gets the same price and splits 50% of the supply. Below the soft cap, refunds are private too."}'
        );
    }

    function _params(uint256 quote) private view returns (IPortalTypes.CreateTaxTokenParams memory p) {
        (p.name, p.symbol, p.meta, p.salt) = (_config.name, _config.symbol, _config.meta, _config.salt);
        (p.totalSupply, p.poolQuote, p.poolToken) = (TOTAL_SUPPLY, quote, TOTAL_SUPPLY - BUYERS_TOKEN);
        (p.buyTaxRate, p.sellTaxRate, p.taxDuration, p.antiFarmerDuration) = (100, 100, 30 days, 1 days);
        p.feeConfigs = new IPortalTypes.FeeConfig[](2); // half of the tax to the creator, half into the pool
        p.feeConfigs[0] = IPortalTypes.FeeConfig(IPortalTypes.FeeSlotType.MARKETING, 5000, abi.encode(IPortalTypes.FeeConfigMarket(creator)));
        p.feeConfigs[1] = IPortalTypes.FeeConfig(IPortalTypes.FeeSlotType.LP_BPS, 5000, "");
        p.exemptAddrs = new address[](0);
        (p.extensionID, p.extensionData) = LaunchExtensionHelper.encodeCreator(creator);
    }

    receive() external payable {
        if (msg.sender != cBNB.underlying()) revert OnlyWBNB();
    }
}

/// @notice Flap calls this to start a sealed round. Rounds can't be upgraded, by Flap or by us.
contract SealedPoolLauncherFactory is LauncherFactoryBase {
    address public immutable portal;
    address public immutable implementation;

    error NotUpgradeable();

    constructor(address portal_, ConfidentialBNB cBNB, ConfidentialTokenDeployer deployer) {
        portal = portal_;
        implementation = address(new SealedPoolLauncher(portal_, cBNB, deployer));
    }

    function _getHub() internal view override returns (address) {
        return portal;
    }

    function _newLauncher(address creator, bytes calldata data) internal override returns (address launcher) {
        launcher = Clones.clone(implementation);
        SealedPoolLauncher(payable(launcher)).initialize{value: msg.value}(creator, abi.decode(data, (SealedConfig)));
    }

    function upgradeVaultImplementation(address) external pure override {
        revert NotUpgradeable();
    }

    function launcherDataSchema() external pure override returns (LauncherDataSchema memory s) {
        s.description = "Sealed pool launch: contributions stay encrypted until the round ends, then only the total opens and the whole pool launches the token.";
        s.fields = new FieldDescriptor[](8);
        s.fields[0] = FieldDescriptor("name", "string", "Token name", 0);
        s.fields[1] = FieldDescriptor("symbol", "string", "Token symbol", 0);
        s.fields[2] = FieldDescriptor("meta", "string", "Metadata URI", 0);
        s.fields[3] = FieldDescriptor("salt", "bytes32", "Salt mined so the token address ends in 0x7777", 0);
        s.fields[4] = FieldDescriptor("softCap", "uint64", "Least BNB to launch; below it everyone is refunded", 6);
        s.fields[5] = FieldDescriptor("walletCap", "uint64", "Most BNB one address can put in", 6);
        s.fields[6] = FieldDescriptor("minBuyers", "uint32", "Fewest buyers for the total to be opened (2 or more)", 0);
        s.fields[7] = FieldDescriptor("duration", "uint32", "How long the round runs, in seconds", 0);
    }
}
