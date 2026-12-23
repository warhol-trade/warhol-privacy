// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {FHE, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {SealedLaunch} from "../src/SealedLaunch.sol";

contract MockDollars is ZamaMultiChainConfig, ERC7984 {
    constructor() ERC7984("Confidential USD", "cUSD", "") {}

    function mint(address to, uint64 amount) external {
        _mint(to, FHE.asEuint64(amount));
    }
}

contract SealedLaunchTest is TestFhevm {
    MockDollars usd;
    SealedLaunch sale;
    Account a;
    Account b;
    Account c;
    Account creator;
    uint64 constant USD = 1e6;
    uint64 constant SUPPLY = 800_000_000e6;

    function setUp() public override {
        super.setUp();
        (a, b, c, creator) = (makeAccount("a"), makeAccount("b"), makeAccount("c"), makeAccount("creator"));
        usd = new MockDollars();
        sale = new SealedLaunch("Banana", "BANANA", "", terms());
        usd.mint(a.addr, 1000 * USD);
        usd.mint(b.addr, 1000 * USD);
        usd.mint(c.addr, 1000 * USD);
    }

    function terms() internal view returns (SealedLaunch.Terms memory) {
        return SealedLaunch.Terms(usd, creator.addr, SUPPLY, 200_000_000e6, 100 * USD, 500 * USD, 2, uint48(block.timestamp + 1 days));
    }

    function buy(Account memory who, uint64 amount) internal {
        (externalEuint64 enc, bytes memory proof) = encryptUint64(amount, address(usd), who.addr);
        vm.prank(who.addr);
        usd.confidentialTransferAndCall(address(sale), enc, proof, "");
    }

    function balance(ERC7984 t, Account memory who) internal returns (uint64) {
        return decrypt(t.confidentialBalanceOf(who.addr), address(t), who.key);
    }

    function paid(Account memory who) internal returns (uint64) {
        return decrypt(sale.paidBy(who.addr), address(sale), who.key);
    }

    function finish() internal {
        vm.warp(block.timestamp + 1 days);
        sale.close();
        (uint64 total, bytes memory proof) = decryptPublicWithSignatures(sale.sealedTotal());
        sale.settle(total, proof);
    }

    function openTotal() external returns (uint64) {
        return decryptPublic(sale.sealedTotal());
    }

    function readAs(address who, uint256 key) external returns (uint64) {
        who;
        return decrypt(sale.paidBy(a.addr), address(sale), key);
    }

    function test_everyonePaysTheSamePrice() public {
        buy(a, 300 * USD);
        buy(b, 100 * USD);
        finish();
        assertEq(uint8(sale.phase()), uint8(SealedLaunch.Phase.Succeeded));
        assertEq(sale.totalRaised(), 400 * USD);
        sale.claim(a.addr);
        sale.claim(b.addr);
        assertEq(balance(sale, a), SUPPLY / 4 * 3);
        assertEq(balance(sale, b), SUPPLY / 4);
        sale.withdrawRaise();
        assertEq(balance(usd, creator), 400 * USD);
        assertEq(balance(sale, creator), 200_000_000e6);
    }

    function test_severalPaymentsAddUp() public {
        buy(a, 100 * USD);
        buy(a, 50 * USD);
        assertEq(paid(a), 150 * USD);
        assertEq(sale.buyers(), 1);
    }

    function test_nobodyCanOpenTheTotalEarly() public {
        buy(a, 300 * USD);
        buy(b, 100 * USD);
        vm.expectRevert();
        this.openTotal();
        vm.expectRevert(SealedLaunch.NotOver.selector);
        sale.close();
    }

    function test_onlyTheBuyerReadsTheirAmount() public {
        buy(a, 300 * USD);
        assertEq(paid(a), 300 * USD);
        vm.expectRevert();
        this.readAs(creator.addr, creator.key);
    }

    function test_paymentOverTheCapComesBackWhole() public {
        buy(a, 400 * USD);
        buy(a, 200 * USD);
        assertEq(paid(a), 400 * USD);
        assertEq(balance(usd, a), 600 * USD);
    }

    function test_payingMoreThanYouHaveCountsAsZero() public {
        usd.mint(address(this), 1);
        Account memory poor = makeAccount("poor");
        usd.mint(poor.addr, 5 * USD);
        buy(poor, 50 * USD);
        assertEq(paid(poor), 0);
        assertEq(balance(usd, poor), 5 * USD);
    }

    function test_belowSoftCapRefundsAll() public {
        buy(a, 30 * USD);
        buy(b, 20 * USD);
        finish();
        assertEq(uint8(sale.phase()), uint8(SealedLaunch.Phase.Failed));
        sale.claim(a.addr);
        sale.claim(b.addr);
        assertEq(balance(usd, a), 1000 * USD);
        assertEq(balance(usd, b), 1000 * USD);
        vm.expectRevert(SealedLaunch.WrongPhase.selector);
        sale.withdrawRaise();
    }

    function test_tooFewBuyersNeverOpensTheTotal() public {
        buy(a, 300 * USD);
        vm.warp(block.timestamp + 1 days);
        sale.close();
        assertEq(uint8(sale.phase()), uint8(SealedLaunch.Phase.Failed));
        assertEq(sale.totalRaised(), 0);
        vm.expectRevert();
        this.openTotal();
        sale.claim(a.addr);
        assertEq(balance(usd, a), 1000 * USD);
    }

    function test_forgedTotalIsRefused() public {
        buy(a, 300 * USD);
        buy(b, 100 * USD);
        vm.warp(block.timestamp + 1 days);
        sale.close();
        (uint64 total, bytes memory proof) = decryptPublicWithSignatures(sale.sealedTotal());
        vm.expectRevert();
        sale.settle(total * 2, proof);
        vm.expectRevert();
        sale.settle(total, "");
    }

    function test_stuckOpeningFreesTheMoney() public {
        buy(a, 300 * USD);
        buy(b, 100 * USD);
        vm.warp(block.timestamp + 1 days);
        sale.close();
        vm.expectRevert(SealedLaunch.NotOver.selector);
        sale.expire();
        vm.warp(block.timestamp + 3 days);
        sale.expire();
        sale.claim(a.addr);
        assertEq(balance(usd, a), 1000 * USD);
    }

    function test_noDoubleClaimOrDoubleWithdraw() public {
        buy(a, 300 * USD);
        buy(b, 100 * USD);
        finish();
        sale.claim(a.addr);
        vm.expectRevert(SealedLaunch.NothingToClaim.selector);
        sale.claim(a.addr);
        vm.expectRevert(SealedLaunch.NothingToClaim.selector);
        sale.claim(c.addr);
        sale.withdrawRaise();
        vm.expectRevert(SealedLaunch.WrongPhase.selector);
        sale.withdrawRaise();
    }

    function test_lateMoneyAndFakeTokensAreRefused() public {
        MockDollars fake = new MockDollars();
        fake.mint(c.addr, 100 * USD);
        (externalEuint64 enc, bytes memory proof) = encryptUint64(100 * USD, address(fake), c.addr);
        vm.prank(c.addr);
        vm.expectRevert();
        fake.confidentialTransferAndCall(address(sale), enc, proof, "");
        vm.warp(block.timestamp + 1 days);
        (enc, proof) = encryptUint64(100 * USD, address(usd), c.addr);
        vm.prank(c.addr);
        vm.expectRevert();
        usd.confidentialTransferAndCall(address(sale), enc, proof, "");
    }

    /// However the money is split, tokens never exceed the supply and the creator gets exactly what buyers paid.
    function testFuzz_sharesNeverExceedSupply(uint64 x, uint64 y, uint64 z) public {
        x = uint64(bound(x, 60 * USD, 500 * USD));
        y = uint64(bound(y, 60 * USD, 500 * USD));
        z = uint64(bound(z, 1, 500 * USD));
        buy(a, x);
        buy(b, y);
        buy(c, z);
        finish();
        sale.claim(a.addr);
        sale.claim(b.addr);
        sale.claim(c.addr);
        uint256 out = uint256(balance(sale, a)) + balance(sale, b) + balance(sale, c);
        assertLe(out, SUPPLY);
        assertGe(out, SUPPLY - 3);
        sale.withdrawRaise();
        assertEq(balance(usd, creator), x + y + z);
    }
}
