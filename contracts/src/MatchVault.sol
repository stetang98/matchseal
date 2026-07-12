// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract MatchVault is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Approval {
        bytes32 reportHash;
        uint256 nonce;
        uint256 deadline;
        bytes signature;
    }

    error ZeroAddress();
    error DuplicateParticipant();
    error InvalidFixtureId();
    error InvalidConfigHash();
    error InvalidFee();
    error InvalidDeadline();
    error InvalidResolutionDeadline();
    error Unauthorized();
    error InvalidState();
    error InvalidReportHash();
    error InvalidReasonHash();
    error ReportMismatch();
    error InvalidCaptain();
    error InvalidNonce();
    error SignatureExpired();
    error DisputeWindowOpen();
    error DisputeWindowClosed();
    error ResolutionWindowOpen();
    error ResolutionWindowClosed();
    error ExactTransferMismatch();

    event Funded(bytes32 indexed fixtureId, address indexed organizer, uint256 amount);
    event ReportProposed(
        bytes32 indexed fixtureId, bytes32 indexed reportHash, address indexed referee
    );
    event DisputeOpened(
        bytes32 indexed fixtureId,
        bytes32 indexed reportHash,
        bytes32 indexed reasonHash,
        address captain
    );
    event Settled(
        bytes32 indexed fixtureId,
        bytes32 indexed reportHash,
        address indexed referee,
        uint256 amount
    );
    event Refunded(bytes32 indexed fixtureId, address indexed organizer, uint256 amount);
    event DisputeResolved(
        bytes32 indexed fixtureId,
        bytes32 indexed reportHash,
        bytes32 indexed reasonHash,
        bool payReferee,
        address destination,
        uint256 amount
    );
    event DisputeTimeoutRefunded(
        bytes32 indexed fixtureId,
        bytes32 indexed reportHash,
        bytes32 indexed reasonHash,
        address caller,
        address organizer,
        uint256 amount
    );

    bytes32 public constant ACCEPT_REPORT_ACTION = keccak256("ACCEPT_REPORT");
    bytes32 public constant MATCH_APPROVAL_TYPEHASH = keccak256(
        "MatchApproval(bytes32 fixtureId,bytes32 reportHash,bytes32 action,uint256 nonce,uint256 deadline)"
    );
    bytes32 public constant DISPUTE_RESOLUTION_TIMEOUT_REFUND =
        keccak256("DISPUTE_RESOLUTION_TIMEOUT_REFUND");

    IERC20 public immutable token;
    address public immutable organizer;
    address public immutable referee;
    address public immutable homeCaptain;
    address public immutable awayCaptain;
    bytes32 public immutable fixtureId;
    bytes32 public immutable fixtureConfigHash;
    uint256 public immutable fee;
    uint256 public immutable disputeDeadline;
    uint256 public immutable resolutionDeadline;

    bytes32 public proposedReportHash;
    bool public funded;
    bool public disputed;
    bool public settled;
    bool public refunded;
    mapping(address captain => uint256 nonce) public nonces;

    constructor(
        address token_,
        address organizer_,
        address referee_,
        address homeCaptain_,
        address awayCaptain_,
        bytes32 fixtureId_,
        bytes32 fixtureConfigHash_,
        uint256 fee_,
        uint256 disputeDeadline_,
        uint256 resolutionDeadline_
    ) EIP712("MatchSeal MatchVault", "1") {
        if (
            token_ == address(0) || organizer_ == address(0) || referee_ == address(0)
                || homeCaptain_ == address(0) || awayCaptain_ == address(0)
        ) revert ZeroAddress();
        if (
            organizer_ == referee_ || organizer_ == homeCaptain_ || organizer_ == awayCaptain_
                || referee_ == homeCaptain_ || referee_ == awayCaptain_
                || homeCaptain_ == awayCaptain_
        ) revert DuplicateParticipant();
        if (fixtureId_ == bytes32(0)) revert InvalidFixtureId();
        if (fixtureConfigHash_ == bytes32(0)) revert InvalidConfigHash();
        if (fee_ == 0) revert InvalidFee();
        if (disputeDeadline_ <= block.timestamp) revert InvalidDeadline();
        if (resolutionDeadline_ <= disputeDeadline_) revert InvalidResolutionDeadline();

        token = IERC20(token_);
        organizer = organizer_;
        referee = referee_;
        homeCaptain = homeCaptain_;
        awayCaptain = awayCaptain_;
        fixtureId = fixtureId_;
        fixtureConfigHash = fixtureConfigHash_;
        fee = fee_;
        disputeDeadline = disputeDeadline_;
        resolutionDeadline = resolutionDeadline_;
    }

    function fund() external nonReentrant {
        if (msg.sender != organizer) revert Unauthorized();
        if (funded || settled || refunded) revert InvalidState();
        if (block.timestamp >= disputeDeadline) revert DisputeWindowClosed();

        funded = true;
        uint256 vaultBefore = token.balanceOf(address(this));
        uint256 organizerBefore = token.balanceOf(organizer);
        token.safeTransferFrom(organizer, address(this), fee);
        uint256 vaultAfter = token.balanceOf(address(this));
        uint256 organizerAfter = token.balanceOf(organizer);
        if (
            vaultAfter < vaultBefore || vaultAfter - vaultBefore != fee
                || organizerAfter > organizerBefore || organizerBefore - organizerAfter != fee
        ) revert ExactTransferMismatch();

        emit Funded(fixtureId, organizer, fee);
    }

    function proposeReport(bytes32 reportHash) external {
        if (msg.sender != referee) revert Unauthorized();
        if (!funded || proposedReportHash != bytes32(0) || settled || refunded) {
            revert InvalidState();
        }
        if (block.timestamp >= disputeDeadline) revert DisputeWindowClosed();
        if (reportHash == bytes32(0)) revert InvalidReportHash();

        proposedReportHash = reportHash;
        emit ReportProposed(fixtureId, reportHash, referee);
    }

    function settle(Approval calldata homeApproval, Approval calldata awayApproval)
        external
        nonReentrant
    {
        if (!funded || proposedReportHash == bytes32(0) || disputed || settled || refunded) {
            revert InvalidState();
        }
        if (block.timestamp >= disputeDeadline) revert DisputeWindowClosed();
        if (
            homeApproval.reportHash != proposedReportHash
                || awayApproval.reportHash != proposedReportHash
                || homeApproval.reportHash != awayApproval.reportHash
        ) revert ReportMismatch();

        _validateApproval(homeCaptain, homeApproval);
        _validateApproval(awayCaptain, awayApproval);

        // Consume both signer-specific nonces before changing settlement state or calling the token.
        nonces[homeCaptain] = homeApproval.nonce + 1;
        nonces[awayCaptain] = awayApproval.nonce + 1;
        settled = true;

        _transferExact(referee);
        emit Settled(fixtureId, proposedReportHash, referee, fee);
    }

    function openDispute(bytes32 reasonHash) external {
        if (msg.sender != homeCaptain && msg.sender != awayCaptain) revert Unauthorized();
        if (!funded || proposedReportHash == bytes32(0) || disputed || settled || refunded) {
            revert InvalidState();
        }
        if (block.timestamp >= disputeDeadline) revert DisputeWindowClosed();
        if (reasonHash == bytes32(0)) revert InvalidReasonHash();

        disputed = true;
        emit DisputeOpened(fixtureId, proposedReportHash, reasonHash, msg.sender);
    }

    function resolveDispute(bool payReferee, bytes32 reasonHash) external nonReentrant {
        if (msg.sender != organizer) revert Unauthorized();
        if (!funded || !disputed || settled || refunded) revert InvalidState();
        if (block.timestamp < disputeDeadline) revert DisputeWindowOpen();
        if (block.timestamp >= resolutionDeadline) revert ResolutionWindowClosed();
        if (reasonHash == bytes32(0)) revert InvalidReasonHash();

        address destination = payReferee ? referee : organizer;
        if (payReferee) settled = true;
        else refunded = true;

        _transferExact(destination);
        emit DisputeResolved(
            fixtureId, proposedReportHash, reasonHash, payReferee, destination, fee
        );
        if (payReferee) emit Settled(fixtureId, proposedReportHash, referee, fee);
        else emit Refunded(fixtureId, organizer, fee);
    }

    function finalizeDisputeTimeout() external nonReentrant {
        if (!funded || !disputed || settled || refunded) revert InvalidState();
        if (block.timestamp < resolutionDeadline) revert ResolutionWindowOpen();

        refunded = true;
        _transferExact(organizer);
        emit DisputeTimeoutRefunded(
            fixtureId,
            proposedReportHash,
            DISPUTE_RESOLUTION_TIMEOUT_REFUND,
            msg.sender,
            organizer,
            fee
        );
        emit Refunded(fixtureId, organizer, fee);
    }

    function refund() external nonReentrant {
        if (msg.sender != organizer) revert Unauthorized();
        if (!funded || disputed || settled || refunded) revert InvalidState();
        if (block.timestamp < disputeDeadline) revert DisputeWindowOpen();

        refunded = true;
        _transferExact(organizer);
        emit Refunded(fixtureId, organizer, fee);
    }

    function approvalDigest(bytes32 reportHash, uint256 nonce, uint256 deadline)
        external
        view
        returns (bytes32)
    {
        return _approvalDigest(reportHash, nonce, deadline);
    }

    function _validateApproval(address expectedCaptain, Approval calldata approval) internal view {
        if (approval.nonce != nonces[expectedCaptain]) revert InvalidNonce();
        if (block.timestamp > approval.deadline) revert SignatureExpired();
        address signer = ECDSA.recover(
            _approvalDigest(approval.reportHash, approval.nonce, approval.deadline),
            approval.signature
        );
        if (signer != expectedCaptain) revert InvalidCaptain();
    }

    function _approvalDigest(bytes32 reportHash, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                MATCH_APPROVAL_TYPEHASH,
                fixtureId,
                reportHash,
                ACCEPT_REPORT_ACTION,
                nonce,
                deadline
            )
        );
        return _hashTypedDataV4(structHash);
    }

    function _transferExact(address recipient) internal {
        uint256 vaultBefore = token.balanceOf(address(this));
        uint256 recipientBefore = token.balanceOf(recipient);
        token.safeTransfer(recipient, fee);
        uint256 vaultAfter = token.balanceOf(address(this));
        uint256 recipientAfter = token.balanceOf(recipient);
        if (
            vaultAfter > vaultBefore || vaultBefore - vaultAfter != fee
                || recipientAfter < recipientBefore || recipientAfter - recipientBefore != fee
        ) revert ExactTransferMismatch();
    }
}
