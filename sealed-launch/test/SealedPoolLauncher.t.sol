// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ConfidentialBNB, ConfidentialTokenDeployer, IWBNB} from "../src/ConfidentialToken.sol";
import {SealedPoolLauncher, SealedPoolLauncherFactory, SealedConfig} from "../src/SealedPoolLauncher.sol";
import {IPortal, IPortalTypes} from "src/flap/IPortal.sol";
import {ILauncherFactory, LauncherRecord} from "src/flap/ILauncher.sol";
import {IStrategy} from "src/flap/IStrategy.sol";
import {Distribution} from "src/flap/Distribution.sol";
import {LaunchVaultAddresses} from "src/flap/LaunchVaultAddresses.sol";

contract MockWBNB is ERC20("Wrapped BNB", "WBNB"), IWBNB {
    function deposit() external payable { _mint(msg.sender, msg.value); }
    function withdraw(uint256 n) external { _burn(msg.sender, n); payable(msg.sender).transfer(n); }
}

contract MockToken is ERC20 {
    constructor(string memory n, string memory s, uint256 supply) ERC20(n, s) { _mint(msg.sender, supply); }
}

/// Keeps Flap's rules that matter here: only the locker launches, once, and the whole allowance must be pulled.
contract MockPortal {
    uint256 public constant SALT_LOCK_FEE = 0.001 ether;
    mapping(bytes32 => address) public locker;
    bool public broken;
    function setBroken(bool b) external { broken = b; }
    function newLauncher(address f, bytes calldata d) external payable returns (address) { return ILauncherFactory(f).newLauncher{value: msg.value}(msg.sender, d); }
    function lockSalt(bytes32 s, uint8) external payable { require(msg.value == SALT_LOCK_FEE && locker[s] == address(0)); locker[s] = msg.sender; }
    function launchTaxTokenV2(IPortalTypes.CreateTaxTokenParams calldata p, Distribution calldata d, IPortalTypes.CreatorBuyParams calldata) external payable returns (address, address) {
        require(!broken && locker[p.salt] == msg.sender && msg.value == p.poolQuote, "portal");
        locker[p.salt] = address(1);
        MockToken t = new MockToken(p.name, p.symbol, p.totalSupply);
        t.approve(d.strategy, d.amount);
        IStrategy(d.strategy).initializeDistribution(address(t), d.amount, d.configData, p.salt);
        require(t.allowance(address(this), d.strategy) == 0, "allowance left");
        return (address(t), address(0xBEEF));
    }
}

abstract contract SealedPoolBase is TestFhevm {
    IPortal portal;
    IWBNB wbnb;
    ConfidentialBNB cBNB;
    SealedPoolLauncherFactory factory;
    SealedPoolLauncher round;
    Account a;
    Account b;
    Account c;
    address creator;
    uint64 constant BNB = 1e6; // cBNB units

    function _chain() internal virtual;
    function _salt() internal virtual returns (bytes32);

    function setUp() public override {
        _chain();
        super.setUp();
        (a, b, c, creator) = (makeAccount("sealed-a"), makeAccount("sealed-b"), makeAccount("sealed-c"), makeAddr("sealed-creator"));
        cBNB = new ConfidentialBNB(wbnb);
        factory = new SealedPoolLauncherFactory(address(portal), cBNB, new ConfidentialTokenDeployer());
        _open(address(factory));
        for (uint256 i; i < 3; i++) {
            address who = [a.addr, b.addr, c.addr][i];
            vm.deal(who, 101 ether);
            vm.prank(who);
            cBNB.wrapBNB{value: 100 ether}(who);
        }
        round = _round(_config());
    }

    function _open(address) internal virtual {}

    function _config() internal returns (SealedConfig memory) {
        return SealedConfig('Sealed "Banana"', "SBANANA", "ipfs://x", _salt(), 10 * BNB, 50 * BNB, 2, 1 days);
    }

    function _round(SealedConfig memory cfg) internal returns (SealedPoolLauncher) {
        uint256 fee = portal.SALT_LOCK_FEE();
        vm.deal(creator, 1 ether);
        vm.prank(creator);
        return SealedPoolLauncher(payable(portal.newLauncher{value: fee}(address(factory), abi.encode(cfg))));
    }

    function join(Account memory who, uint64 amount) internal {
        (externalEuint64 enc, bytes memory proof) = encryptUint64(amount, address(cBNB), who.addr);
        vm.prank(who.addr);
        cBNB.confidentialTransferAndCall(address(round), enc, proof, "");
    }

    function balance(ERC7984 t, Account memory who) internal returns (uint64) {
        return decrypt(t.confidentialBalanceOf(who.addr), address(t), who.key);
    }

    function finish() internal {
        vm.warp(round.endsAt());
        round.close();
        (uint64 total, bytes memory proof) = decryptPublicWithSignatures(euint64.wrap(round.unwrapId()));
        round.settle(total, proof);
    }

    function openTotal() external returns (uint64) {
        return decryptPublic(round.sealedTotal());
    }

    function readAs(uint256 key) external returns (uint64) {
        return decrypt(round.paidBy(a.addr), address(round), key);
    }

    function test_wholeJourney() public {
        join(a, 30 * BNB);
        join(b, 10 * BNB);
        assertEq(balance(cBNB, a), 70 * BNB);
        vm.expectRevert();
        this.openTotal(); // nobody can open the total while the round runs
        vm.expectRevert();
        this.readAs(b.key); // and nobody but the buyer reads an amount
        assertEq(this.readAs(a.key), 30 * BNB);
        finish();
        assertEq(round.totalRaised(), 40 * BNB);
        round.launch();
        IERC20 token = IERC20(round.token());
        assertGt(address(token).code.length, 0);
        assertEq(address(round).balance, 0, "the whole pool went into the launch");
        round.claim(a.addr);
        round.claim(b.addr);
        ERC7984 ct = ERC7984(address(round.cToken()));
        assertEq(balance(ct, a), 375_000e6);
        assertEq(balance(ct, b), 125_000e6);
        assertEq(token.balanceOf(a.addr), 0, "the plain token shows nothing about who got what");
        // a buyer turns the encrypted share into the plain token
        (externalEuint64 enc, bytes memory p) = encryptUint64(1000e6, address(ct), a.addr);
        vm.startPrank(a.addr);
        bytes32 id = round.cToken().unwrap(a.addr, a.addr, enc, p);
        vm.stopPrank();
        (uint64 clear, bytes memory proof) = decryptPublicWithSignatures(euint64.wrap(id));
        round.cToken().finalizeUnwrap(id, clear, proof);
        assertEq(token.balanceOf(a.addr), 1000 ether);
        vm.expectRevert(SealedPoolLauncher.NothingToClaim.selector);
        round.claim(a.addr);
        vm.expectRevert(SealedPoolLauncher.WrongPhase.selector);
        round.launch();
    }

    function test_belowTheSoftCapEveryoneIsRefundedPrivately() public {
        join(a, 3 * BNB);
        join(b, 2 * BNB);
        finish();
        assertEq(uint8(round.phase()), uint8(SealedPoolLauncher.Phase.Failed));
        vm.expectRevert(SealedPoolLauncher.WrongPhase.selector);
        round.launch();
        round.claim(a.addr);
        round.claim(b.addr);
        assertEq(balance(cBNB, a), 100 * BNB);
        assertEq(balance(cBNB, b), 100 * BNB);
        assertEq(wbnb.balanceOf(address(round)), 0);
    }

    function test_tooFewBuyersNeverOpensTheTotal() public {
        join(a, 30 * BNB);
        vm.warp(round.endsAt());
        round.close();
        assertEq(uint8(round.phase()), uint8(SealedPoolLauncher.Phase.Failed));
        vm.expectRevert();
        this.openTotal();
        round.claim(a.addr);
        assertEq(balance(cBNB, a), 100 * BNB);
    }

    function test_overTheWalletCapComesBackWhole() public {
        join(a, 40 * BNB);
        join(a, 20 * BNB);
        assertEq(this.readAs(a.key), 40 * BNB);
        assertEq(balance(cBNB, a), 60 * BNB);
    }

    function test_someoneElseFinishingTheUnwrapChangesNothing() public {
        join(a, 30 * BNB);
        join(b, 10 * BNB);
        vm.warp(round.endsAt());
        round.close();
        (uint64 total, bytes memory proof) = decryptPublicWithSignatures(euint64.wrap(round.unwrapId()));
        cBNB.finalizeUnwrap(round.unwrapId(), total, proof);
        vm.expectRevert();
        round.settle(total + 1, proof); // a made-up total has no signatures
        round.settle(total, proof);
        round.launch();
        assertEq(uint8(round.phase()), uint8(SealedPoolLauncher.Phase.Launched));
    }

    function test_guards() public {
        vm.expectRevert(SealedPoolLauncher.NotOver.selector);
        round.close();
        vm.expectRevert(SealedPoolLauncher.WrongToken.selector);
        round.onConfidentialTransferReceived(a.addr, a.addr, euint64.wrap(0), "");
        vm.expectRevert(SealedPoolLauncher.OnlyPortal.selector);
        round.initializeDistribution(address(1), 1, "", 0);
        SealedConfig memory cfg = _config();
        vm.expectRevert(SealedPoolLauncher.AlreadySetUp.selector);
        round.initialize(a.addr, cfg);
        address impl = factory.implementation();
        vm.expectRevert(SealedPoolLauncher.AlreadySetUp.selector);
        SealedPoolLauncher(payable(impl)).initialize(a.addr, cfg);
        vm.expectRevert();
        factory.newLauncher(a.addr, abi.encode(cfg)); // only Flap's portal
        vm.expectRevert(SealedPoolLauncherFactory.NotUpgradeable.selector);
        factory.upgradeVaultImplementation(address(1));
        vm.warp(round.endsAt());
        (externalEuint64 enc, bytes memory proof) = encryptUint64(BNB, address(cBNB), a.addr);
        vm.prank(a.addr);
        vm.expectRevert(SealedPoolLauncher.Over.selector);
        cBNB.confidentialTransferAndCall(address(round), enc, proof, "");
    }
}

contract SealedPoolTest is SealedPoolBase {
    uint256 n;

    function _chain() internal override {
        portal = IPortal(address(new MockPortal()));
        wbnb = new MockWBNB();
    }

    function _salt() internal override returns (bytes32) {
        return keccak256(abi.encode(++n));
    }

    function test_aLaunchFlapRefusesGivesTheMoneyBack() public {
        join(a, 30 * BNB);
        join(b, 10 * BNB);
        finish();
        MockPortal(address(portal)).setBroken(true);
        vm.expectRevert("portal");
        round.launch();
        vm.expectRevert(SealedPoolLauncher.NotOver.selector);
        round.expire();
        vm.warp(block.timestamp + 3 days);
        round.expire();
        round.claim(a.addr);
        round.claim(b.addr);
        assertEq(balance(cBNB, a), 100 * BNB);
        assertEq(balance(cBNB, b), 100 * BNB);
    }

    function test_descriptionIsValidJson() public view {
        string memory d = round.description();
        assertEq(vm.parseJsonString(d, ".name"), 'Sealed "Banana"');
        assertEq(vm.parseJsonString(d, ".targetRaise"), "10000000000000000000");
    }

    function testFuzz_sharesNeverExceedTheSupply(uint64 x, uint64 y) public {
        (x, y) = (uint64(bound(x, 5 * BNB, 50 * BNB)), uint64(bound(y, 5 * BNB, 50 * BNB)));
        join(a, x);
        join(b, y);
        finish();
        round.launch();
        round.claim(a.addr);
        round.claim(b.addr);
        ERC7984 ct = ERC7984(address(round.cToken()));
        uint256 got = uint256(balance(ct, a)) + balance(ct, b);
        assertLe(got, 500_000e6);
        assertGe(got, 500_000e6 - 2);
    }
}

interface IFlapAdmin {
    function setLauncherFactoryMultiplier(address, uint16, bool) external;
}

interface IOwned {
    function owner() external view returns (address);
}

/// The same journeys against Flap's real portal and Zama's real contracts, on a fork of BNB testnet and of BNB Chain.
/// Run with FORK=1. The one thing standing in for Flap is opening the factory, which only their admin can do.
abstract contract SealedPoolFork is SealedPoolBase {
    address constant TOKEN_IMPL = 0x7777c57ff7dc441c1715b2e36fa581c48B782222;
    uint256 n;

    function _chain() internal override {
        vm.skip(!vm.envOr("FORK", false));
        (string memory chain, address wbnb_) = _where();
        fhevm.createSelectFork(getFhevmChain(chain));
        portal = IPortal(LaunchVaultAddresses.hub());
        wbnb = IWBNB(wbnb_);
    }

    function _where() internal virtual returns (string memory chain, address wbnb_);

    function _open(address f) internal override {
        vm.prank(IOwned(0x0000Ed588dfc01749C20bA69b5f8c77d706E0000).owner());
        IFlapAdmin(address(portal)).setLauncherFactoryMultiplier(f, 10_000, true);
    }

    function _salt() internal override returns (bytes32 s) {
        bytes32 code = keccak256(abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", TOKEN_IMPL, hex"5af43d82803e903d91602b57fd5bf3"));
        bytes memory buf = abi.encodePacked(bytes1(0xff), address(portal), bytes32(0), code);
        uint256 seed = uint256(uint160(address(factory))) << 96 | ++n << 64;
        for (uint256 i = 1;; ++i) { // one buffer, reused: thousands of tries must not grow memory
            uint256 at;
            assembly ("memory-safe") {
                mstore(0x00, or(seed, i))
                s := keccak256(0x00, 0x20)
                mstore(add(buf, 53), s)
                at := keccak256(add(buf, 32), 85)
            }
            if (uint16(at) == 0x7777) {
                assertEq(uint16(uint160(Clones.predictDeterministicAddress(TOKEN_IMPL, s, address(portal)))), 0x7777);
                return s;
            }
        }
    }

    function test_theTokenIsAFlapToken() public {
        join(a, 30 * BNB);
        join(b, 10 * BNB);
        finish();
        round.launch();
        assertEq(uint16(uint160(round.token())), 0x7777);
        assertEq(IERC20(round.token()).balanceOf(round.pool()), 500_000 ether, "half of the supply is in the pool");
        assertEq(wbnb.balanceOf(round.pool()), 40 ether, "with the whole raise");
        assertEq(portal.getLauncher(address(round)).launcherFactory, address(factory));
    }
}

contract SealedPoolTestnetFork is SealedPoolFork {
    function _where() internal pure override returns (string memory, address) {
        return ("bnb_smart_chain_testnet", 0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd);
    }
}

contract SealedPoolMainnetFork is SealedPoolFork {
    function _where() internal pure override returns (string memory, address) {
        return ("bnb_smart_chain", 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c);
    }
}
