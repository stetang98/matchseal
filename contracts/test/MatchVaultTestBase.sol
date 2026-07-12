// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MatchVault} from "../src/MatchVault.sol";
import {MockUSDT} from "../src/MockUSDT.sol";

abstract contract MatchVaultTestBase is Test {
    bytes32 internal constant FIXTURE_ID = keccak256("fixture");
    bytes32 internal constant CONFIG_HASH = keccak256("config");
    bytes32 internal constant REPORT_HASH = keccak256("report");
    bytes32 internal constant OTHER_REPORT_HASH = keccak256("other report");
    bytes32 internal constant REASON_HASH = keccak256("reason");
    bytes32 internal constant TIMEOUT_REASON_HASH = keccak256("DISPUTE_RESOLUTION_TIMEOUT_REFUND");
    bytes32 internal constant ACCEPT_REPORT = keccak256("ACCEPT_REPORT");
    bytes32 internal constant DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 internal constant APPROVAL_TYPEHASH = keccak256(
        "MatchApproval(bytes32 fixtureId,bytes32 reportHash,bytes32 action,uint256 nonce,uint256 deadline)"
    );
    uint256 internal constant FEE = 25_000_000;

    MatchVault internal vault;
    MockUSDT internal token;
    address internal organizer;
    address internal referee;
    address internal homeCaptain;
    address internal awayCaptain;
    uint256 internal refereeKey;
    uint256 internal homeKey;
    uint256 internal awayKey;

    function setUp() public virtual {
        organizer = makeAddr("organizer");
        (referee, refereeKey) = makeAddrAndKey("referee");
        (homeCaptain, homeKey) = makeAddrAndKey("homeCaptain");
        (awayCaptain, awayKey) = makeAddrAndKey("awayCaptain");
        token = new MockUSDT();
        vault = _deploy(address(token), block.timestamp + 7 days);
    }

    function _deploy(address tokenAddress, uint256 deadline) internal returns (MatchVault) {
        return _deployRaw(tokenAddress, FIXTURE_ID, CONFIG_HASH, FEE, deadline, deadline + 7 days);
    }

    function _deployRaw(
        address tokenAddress,
        bytes32 id,
        bytes32 config,
        uint256 amount,
        uint256 deadline
    ) internal returns (MatchVault) {
        return _deployRaw(tokenAddress, id, config, amount, deadline, deadline + 7 days);
    }

    function _deployRaw(
        address tokenAddress,
        bytes32 id,
        bytes32 config,
        uint256 amount,
        uint256 deadline,
        uint256 resolutionDeadline
    ) internal returns (MatchVault) {
        return new MatchVault(
            tokenAddress,
            organizer,
            referee,
            homeCaptain,
            awayCaptain,
            id,
            config,
            amount,
            deadline,
            resolutionDeadline
        );
    }

    function _prepareFunding(MatchVault target, MockUSDT targetToken) internal {
        uint256 targetFee = target.fee();
        targetToken.mint(organizer, targetFee);
        vm.prank(organizer);
        targetToken.approve(address(target), targetFee);
    }

    function _fund(MatchVault target, MockUSDT targetToken) internal {
        _prepareFunding(target, targetToken);
        vm.prank(organizer);
        target.fund();
    }

    function _propose(MatchVault target) internal {
        vm.prank(referee);
        target.proposeReport(REPORT_HASH);
    }

    function _fundAndPropose(MatchVault target, MockUSDT targetToken) internal {
        _fund(target, targetToken);
        _propose(target);
    }

    function _fundProposeAndDispute(MatchVault target, MockUSDT targetToken) internal {
        _fundAndPropose(target, targetToken);
        vm.prank(homeCaptain);
        target.openDispute(REASON_HASH);
    }

    function _signBoth(MatchVault target, bytes32 reportHash)
        internal
        view
        returns (MatchVault.Approval memory, MatchVault.Approval memory)
    {
        return _signBoth(target, reportHash, block.timestamp + 1 days);
    }

    function _signBoth(MatchVault target, bytes32 reportHash, uint256 deadline)
        internal
        view
        returns (MatchVault.Approval memory home, MatchVault.Approval memory away)
    {
        bytes32 digest = _digest(target, reportHash, 0, deadline);
        home = MatchVault.Approval(reportHash, 0, deadline, _sign(homeKey, digest));
        away = MatchVault.Approval(reportHash, 0, deadline, _sign(awayKey, digest));
    }

    function _signBothFor(
        MatchVault target,
        bytes32 reportHash,
        uint256 chainId,
        address verifyingContract,
        string memory name,
        string memory version
    ) internal view returns (MatchVault.Approval memory home, MatchVault.Approval memory away) {
        uint256 deadline = block.timestamp + 1 days;
        bytes32 digest =
            _digestFor(target, reportHash, 0, deadline, chainId, verifyingContract, name, version);
        home = MatchVault.Approval(reportHash, 0, deadline, _sign(homeKey, digest));
        away = MatchVault.Approval(reportHash, 0, deadline, _sign(awayKey, digest));
    }

    function _digest(MatchVault target, bytes32 reportHash, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        return _digestFor(
            target,
            reportHash,
            nonce,
            deadline,
            block.chainid,
            address(target),
            "MatchSeal MatchVault",
            "1"
        );
    }

    function _digestFor(
        MatchVault target,
        bytes32 reportHash,
        uint256 nonce,
        uint256 deadline,
        uint256 chainId,
        address verifyingContract,
        string memory name,
        string memory version
    ) internal view returns (bytes32) {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifyingContract
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                APPROVAL_TYPEHASH, target.fixtureId(), reportHash, ACCEPT_REPORT, nonce, deadline
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }
}
