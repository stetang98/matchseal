// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {MockUSDT} from "../../src/MockUSDT.sol";

contract ReentrantToken is MockUSDT {
    address internal callbackTarget;
    bytes internal callbackData;
    bool internal callbackEnabled;

    function configure(address target, bytes calldata data) external {
        callbackTarget = target;
        callbackData = data;
        callbackEnabled = true;
    }

    function _update(address from, address to, uint256 amount) internal override {
        if (callbackEnabled && from != address(0)) {
            callbackEnabled = false;
            (bool success, bytes memory result) = callbackTarget.call(callbackData);
            if (!success) {
                assembly ("memory-safe") {
                    revert(add(result, 32), mload(result))
                }
            }
        }
        super._update(from, to, amount);
    }
}
