// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {FHE} from "@fhevm/solidity/lib/FHE.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";

interface IWBNB is IERC20 {
    function deposit() external payable;
    function withdraw(uint256) external;
}

/// @notice The encrypted form of one token, 1:1. No owner, no fee, no way to stop anyone turning it back.
contract ConfidentialToken is ZamaMultiChainConfig, ERC7984ERC20Wrapper {
    constructor(IERC20 token, string memory name_, string memory symbol_) ERC7984(name_, symbol_, "") ERC7984ERC20Wrapper(token) {}
}

/// @notice Confidential BNB: send BNB in, hold it with an encrypted balance. One unit is 0.000001 BNB.
contract ConfidentialBNB is ConfidentialToken {
    error NotWholeUnits();

    constructor(IWBNB wbnb) ConfidentialToken(wbnb, "Confidential BNB", "cBNB") {}

    /// @dev What is turned in is public; what is later paid out of the balance is not. Turning in more than one pays keeps it so.
    function wrapBNB(address to) external payable {
        if (msg.value == 0 || msg.value % rate() != 0) revert NotWholeUnits();
        IWBNB(underlying()).deposit{value: msg.value}();
        _mint(to, FHE.asEuint64(SafeCast.toUint64(msg.value / rate())));
    }
}

/// @notice Holds ConfidentialToken's code, so a pool launch itself stays small.
contract ConfidentialTokenDeployer {
    function deploy(IERC20 token, string memory name, string memory symbol) external returns (ConfidentialToken) {
        return new ConfidentialToken(token, name, symbol);
    }
}
