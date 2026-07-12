// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {MockUSDT} from "../../src/MockUSDT.sol";

contract FeeToken is MockUSDT {
    address internal taxSender;
    address internal taxRecipient;

    function setTaxSender(address account) external {
        taxSender = account;
    }

    function setTaxRecipient(address account) external {
        taxRecipient = account;
    }

    function _update(address from, address to, uint256 amount) internal override {
        bool taxed = (taxSender != address(0) && from == taxSender)
            || (taxRecipient != address(0) && to == taxRecipient);
        if (amount > 1 && taxed) {
            uint256 tax = amount / 10;
            super._update(from, to, amount - tax);
            super._update(from, address(0), tax);
        } else {
            super._update(from, to, amount);
        }
    }
}
