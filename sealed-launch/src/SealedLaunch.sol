// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, euint128} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {IERC7984Receiver} from "@openzeppelin/confidential-contracts/interfaces/IERC7984Receiver.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";

/// @title Sealed launch: a token sale where nobody can see demand until it is over
/// @notice Buyers send confidential dollars (ERC-7984). Every amount, and the running total, stays encrypted, so there
/// is nothing to snipe, copy or front-run. When the sale ends only the total is opened. Everyone then pays the same
/// price, total / saleSupply, whenever they came in. What each buyer paid and got stays private to them.
///
/// Public: who took part and when, how many took part, the final total. Private: each amount paid and received.
/// Nobody, the creator included, can open an amount, stop a refund or take the money of a failed sale: there is no owner.
/// This contract is also the token that is sold.
contract SealedLaunch is ZamaMultiChainConfig, ERC7984, IERC7984Receiver {
    enum Phase { Open, Closing, Succeeded, Failed }

    struct Terms {
        IERC7984 payToken; // confidential dollars, e.g. cUSDT
        address creator; // receives the raise and creatorSupply, only if the sale succeeds
        uint64 saleSupply; // split between buyers by what they paid
        uint64 creatorSupply;
        uint64 softCap; // below this total everyone is refunded
        uint64 walletCap; // most one address can pay; a payment that would go over is returned whole
        uint32 minBuyers; // fewer than this and the total is never opened: it would give single amounts away
        uint48 endsAt;
    }

    /// @notice If the total can't be opened within this time after the end, buyers get their money back.
    uint48 public constant SETTLE_WINDOW = 3 days;

    Terms public terms;
    Phase public phase;
    uint32 public buyers;
    uint64 public totalRaised; // zero until settled
    bool public raiseWithdrawn;
    euint64 private _total;
    mapping(address => euint64) private _paid;
    mapping(address => bool) public joined;
    mapping(address => bool) public claimed;

    event Joined(address indexed buyer);
    event Closing(bytes32 totalHandle);
    event Settled(bool success, uint64 totalRaised);
    event Claimed(address indexed buyer, bool refunded);

    error BadTerms();
    error WrongToken();
    error WrongPhase();
    error NotOver();
    error Over();
    error NothingToClaim();

    constructor(string memory name_, string memory symbol_, string memory uri_, Terms memory t) ERC7984(name_, symbol_, uri_) {
        if (
            address(t.payToken) == address(0) || t.creator == address(0) || t.saleSupply == 0 || t.softCap == 0 || t.walletCap == 0
                || t.minBuyers < 2 || t.endsAt <= block.timestamp || uint256(t.saleSupply) + t.creatorSupply >= type(uint64).max
        ) revert BadTerms();
        terms = t;
    }

    /// @notice Joining the sale: call payToken.confidentialTransferAndCall(thisContract, encryptedAmount, proof, "").
    /// @dev Answering false sends the whole payment back, so one that breaks the wallet cap never enters the sale. The
    /// chain can't tell that from an accepted one; the buyer can, by decrypting paidBy(self).
    function onConfidentialTransferReceived(address, address from, euint64 amount, bytes calldata) external returns (ebool ok) {
        if (msg.sender != address(terms.payToken)) revert WrongToken();
        if (block.timestamp >= terms.endsAt) revert Over();
        euint64 next = FHE.add(_paid[from], amount);
        ok = FHE.le(next, terms.walletCap);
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

    /// @notice After the end, anyone can ask for the total to be opened. With too few buyers it fails without opening.
    function close() external {
        if (phase != Phase.Open) revert WrongPhase();
        if (block.timestamp < terms.endsAt) revert NotOver();
        if (buyers < terms.minBuyers) return _settle(false, 0);
        phase = Phase.Closing;
        FHE.makePubliclyDecryptable(_total);
        emit Closing(FHE.toBytes32(_total));
    }

    /// @notice Anyone can bring the opened total; it only counts with the key network's signatures over it.
    function settle(uint64 clearTotal, bytes calldata proof) external {
        if (phase != Phase.Closing) revert WrongPhase();
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(_total);
        FHE.checkSignatures(handles, abi.encode(clearTotal), proof);
        _settle(clearTotal >= terms.softCap, clearTotal);
    }

    /// @notice The way out if the total is never opened: after the window, everyone can take their money back.
    function expire() external {
        if (phase != Phase.Open && phase != Phase.Closing) revert WrongPhase();
        if (block.timestamp < uint256(terms.endsAt) + SETTLE_WINDOW) revert NotOver();
        _settle(false, 0);
    }

    function _settle(bool success, uint64 clearTotal) private {
        phase = success ? Phase.Succeeded : Phase.Failed;
        totalRaised = clearTotal;
        emit Settled(success, clearTotal);
    }

    /// @notice Sends a buyer their tokens, or their money back if the sale failed. Anyone can call it for them.
    function claim(address buyer) external {
        if (phase != Phase.Succeeded && phase != Phase.Failed) revert WrongPhase();
        if (!joined[buyer] || claimed[buyer]) revert NothingToClaim();
        claimed[buyer] = true;
        bool refund = phase == Phase.Failed;
        if (refund) {
            _pay(buyer, _paid[buyer]);
        } else {
            // 128 bits: paid * saleSupply can't overflow, and the result is never above saleSupply. Rounds down.
            euint128 share = FHE.div(FHE.mul(FHE.asEuint128(_paid[buyer]), uint128(terms.saleSupply)), uint128(totalRaised));
            _mint(buyer, FHE.asEuint64(share));
        }
        emit Claimed(buyer, refund);
    }

    /// @notice Pays the raise and the creator's tokens to the creator. Only after success, only once, callable by anyone.
    function withdrawRaise() external {
        if (phase != Phase.Succeeded || raiseWithdrawn) revert WrongPhase();
        raiseWithdrawn = true;
        _pay(terms.creator, _total);
        if (terms.creatorSupply > 0) _mint(terms.creator, FHE.asEuint64(terms.creatorSupply));
    }

    function _pay(address to, euint64 amount) private {
        FHE.allowTransient(amount, address(terms.payToken));
        terms.payToken.confidentialTransfer(to, amount);
    }

    /// @notice What a buyer has in the sale, encrypted. Only that buyer can decrypt it.
    function paidBy(address buyer) external view returns (euint64) {
        return _paid[buyer];
    }

    /// @notice The encrypted running total. Nobody can decrypt it before close().
    function sealedTotal() external view returns (euint64) {
        return _total;
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }
}
