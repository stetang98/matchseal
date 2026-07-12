// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MatchVault} from "../src/MatchVault.sol";
import {MockUSDT} from "../src/MockUSDT.sol";

contract MatchVaultTest is Test {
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

    function setUp() public {
        organizer = makeAddr("organizer");
        (referee, refereeKey) = makeAddrAndKey("referee");
        (homeCaptain, homeKey) = makeAddrAndKey("homeCaptain");
        (awayCaptain, awayKey) = makeAddrAndKey("awayCaptain");
        token = new MockUSDT();
        vault = _deploy(address(token), block.timestamp + 7 days);
    }

    function test_constructorStoresFixedConfiguration() public view {
        assertEq(address(vault.token()), address(token));
        assertEq(vault.organizer(), organizer);
        assertEq(vault.referee(), referee);
        assertEq(vault.homeCaptain(), homeCaptain);
        assertEq(vault.awayCaptain(), awayCaptain);
        assertEq(vault.fixtureId(), FIXTURE_ID);
        assertEq(vault.fixtureConfigHash(), CONFIG_HASH);
        assertEq(vault.fee(), FEE);
        assertEq(vault.disputeDeadline(), block.timestamp + 7 days);
        assertEq(vault.resolutionDeadline(), block.timestamp + 14 days);
    }

    function testFuzz_constructorRejectsZeroAddresses(uint8 index) public {
        index = uint8(bound(index, 0, 4));
        address[5] memory addresses = [address(token), organizer, referee, homeCaptain, awayCaptain];
        addresses[index] = address(0);

        vm.expectRevert(MatchVault.ZeroAddress.selector);
        new MatchVault(
            addresses[0],
            addresses[1],
            addresses[2],
            addresses[3],
            addresses[4],
            FIXTURE_ID,
            CONFIG_HASH,
            FEE,
            block.timestamp + 1,
            block.timestamp + 2
        );
    }

    function testFuzz_constructorRejectsDuplicateParticipantRoles(uint8 first, uint8 second)
        public
    {
        first = uint8(bound(first, 0, 3));
        second = uint8(bound(second, 0, 2));
        if (second >= first) second++;
        address[4] memory roles = [organizer, referee, homeCaptain, awayCaptain];
        roles[second] = roles[first];

        vm.expectRevert(MatchVault.DuplicateParticipant.selector);
        new MatchVault(
            address(token),
            roles[0],
            roles[1],
            roles[2],
            roles[3],
            FIXTURE_ID,
            CONFIG_HASH,
            FEE,
            block.timestamp + 1,
            block.timestamp + 2
        );
    }

    function test_constructorRejectsZeroFixtureId() public {
        vm.expectRevert(MatchVault.InvalidFixtureId.selector);
        _deployRaw(address(token), bytes32(0), CONFIG_HASH, FEE, block.timestamp + 1);
    }

    function test_constructorRejectsZeroConfigHash() public {
        vm.expectRevert(MatchVault.InvalidConfigHash.selector);
        _deployRaw(address(token), FIXTURE_ID, bytes32(0), FEE, block.timestamp + 1);
    }

    function test_constructorRejectsZeroFee() public {
        vm.expectRevert(MatchVault.InvalidFee.selector);
        _deployRaw(address(token), FIXTURE_ID, CONFIG_HASH, 0, block.timestamp + 1);
    }

    function test_constructorRejectsDeadlineNotInFuture() public {
        vm.expectRevert(MatchVault.InvalidDeadline.selector);
        _deployRaw(address(token), FIXTURE_ID, CONFIG_HASH, FEE, block.timestamp);
    }

    function test_constructorRejectsResolutionDeadlineNotAfterDisputeDeadline() public {
        uint256 deadline = block.timestamp + 1 days;
        vm.expectRevert(MatchVault.InvalidResolutionDeadline.selector);
        _deployRaw(address(token), FIXTURE_ID, CONFIG_HASH, FEE, deadline, deadline);
    }

    function test_fundTakesExactlyFeeFromOrganizer() public {
        _prepareFunding(vault, token);
        vm.expectEmit(true, true, false, true, address(vault));
        emit Funded(FIXTURE_ID, organizer, FEE);

        vm.prank(organizer);
        vault.fund();

        assertTrue(vault.funded());
        assertEq(token.balanceOf(organizer), 0);
        assertEq(token.balanceOf(address(vault)), FEE);
    }

    function test_fundRejectsUnauthorizedCaller() public {
        _prepareFunding(vault, token);
        vm.expectRevert(MatchVault.Unauthorized.selector);
        vault.fund();
    }

    function test_fundRejectsDuplicateFunding() public {
        _fund(vault, token);
        vm.expectRevert(MatchVault.InvalidState.selector);
        vm.prank(organizer);
        vault.fund();
    }

    function test_fundRejectsFeeOnTransferMismatch() public {
        FeeToken taxed = new FeeToken();
        MatchVault taxedVault = _deploy(address(taxed), block.timestamp + 7 days);
        taxed.setTaxRecipient(address(taxedVault));
        _prepareFunding(taxedVault, taxed);

        vm.expectRevert(MatchVault.ExactTransferMismatch.selector);
        vm.prank(organizer);
        taxedVault.fund();

        assertFalse(taxedVault.funded());
        assertEq(taxed.balanceOf(address(taxedVault)), 0);
    }

    function test_refereeProposesOneReport() public {
        _fund(vault, token);
        vm.expectEmit(true, true, true, true, address(vault));
        emit ReportProposed(FIXTURE_ID, REPORT_HASH, referee);
        vm.prank(referee);
        vault.proposeReport(REPORT_HASH);
        assertEq(vault.proposedReportHash(), REPORT_HASH);
    }

    function test_proposalRequiresFundingAndReferee() public {
        vm.expectRevert(MatchVault.InvalidState.selector);
        vm.prank(referee);
        vault.proposeReport(REPORT_HASH);

        _fund(vault, token);
        vm.expectRevert(MatchVault.Unauthorized.selector);
        vault.proposeReport(REPORT_HASH);
    }

    function test_proposalRejectsZeroHashAndReplacement() public {
        _fund(vault, token);
        vm.expectRevert(MatchVault.InvalidReportHash.selector);
        vm.prank(referee);
        vault.proposeReport(bytes32(0));

        _propose(vault);
        vm.expectRevert(MatchVault.InvalidState.selector);
        vm.prank(referee);
        vault.proposeReport(OTHER_REPORT_HASH);
    }

    function test_liveActionsCloseAtAbsoluteDisputeDeadline() public {
        MatchVault unfunded = _deploy(address(token), block.timestamp + 1 days);
        _prepareFunding(unfunded, token);

        MatchVault unreported = _deploy(address(token), block.timestamp + 1 days);
        _fund(unreported, token);

        MatchVault reported = _deploy(address(token), block.timestamp + 1 days);
        _fundAndPropose(reported, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(reported, REPORT_HASH, block.timestamp + 2 days);

        vm.warp(unfunded.disputeDeadline());
        vm.expectRevert(MatchVault.DisputeWindowClosed.selector);
        vm.prank(organizer);
        unfunded.fund();

        vm.expectRevert(MatchVault.DisputeWindowClosed.selector);
        vm.prank(referee);
        unreported.proposeReport(REPORT_HASH);

        vm.expectRevert(MatchVault.DisputeWindowClosed.selector);
        reported.settle(home, away);

        vm.expectRevert(MatchVault.DisputeWindowClosed.selector);
        vm.prank(homeCaptain);
        reported.openDispute(REASON_HASH);
    }

    function test_settlesOnlyAfterBothCaptainsSignSameReport() public {
        _fundAndPropose(vault, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(vault, REPORT_HASH);
        vm.expectEmit(true, true, true, true, address(vault));
        emit Settled(FIXTURE_ID, REPORT_HASH, referee, FEE);

        vault.settle(home, away);

        assertTrue(vault.settled());
        assertEq(vault.nonces(homeCaptain), 1);
        assertEq(vault.nonces(awayCaptain), 1);
        assertEq(token.balanceOf(referee), FEE);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_refereeCannotApproveOwnFee() public {
        _fundAndPropose(vault, token);
        uint256 deadline = block.timestamp + 1 days;
        bytes memory refereeSig = _sign(refereeKey, _digest(vault, REPORT_HASH, 0, deadline));
        MatchVault.Approval memory forged =
            MatchVault.Approval(REPORT_HASH, 0, deadline, refereeSig);

        vm.expectRevert(MatchVault.InvalidCaptain.selector);
        vault.settle(forged, forged);
    }

    function test_approvalDigestExactlyMatchesTask3TypedData() public view {
        uint256 deadline = block.timestamp + 1 days;
        assertEq(
            vault.approvalDigest(REPORT_HASH, 0, deadline), _digest(vault, REPORT_HASH, 0, deadline)
        );
    }

    function test_settlementRejectsDuplicateAndNonceReplay() public {
        _fundAndPropose(vault, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(vault, REPORT_HASH);
        vault.settle(home, away);

        vm.expectRevert(MatchVault.InvalidState.selector);
        vault.settle(home, away);
        assertEq(vault.nonces(homeCaptain), 1);
        assertEq(vault.nonces(awayCaptain), 1);
    }

    function test_settlementRejectsWrongReport() public {
        _fundAndPropose(vault, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(vault, OTHER_REPORT_HASH);
        vm.expectRevert(MatchVault.ReportMismatch.selector);
        vault.settle(home, away);
    }

    function test_settlementRejectsWrongChain() public {
        _fundAndPropose(vault, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) = _signBothFor(
            vault, REPORT_HASH, block.chainid + 1, address(vault), "MatchSeal MatchVault", "1"
        );
        vm.expectRevert(MatchVault.InvalidCaptain.selector);
        vault.settle(home, away);
    }

    function test_settlementRejectsWrongDomainName() public {
        _fundAndPropose(vault, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBothFor(vault, REPORT_HASH, block.chainid, address(vault), "MatchSeal", "1");
        vm.expectRevert(MatchVault.InvalidCaptain.selector);
        vault.settle(home, away);
    }

    function test_settlementRejectsWrongVerifyingContract() public {
        _fundAndPropose(vault, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) = _signBothFor(
            vault, REPORT_HASH, block.chainid, makeAddr("otherVault"), "MatchSeal MatchVault", "1"
        );
        vm.expectRevert(MatchVault.InvalidCaptain.selector);
        vault.settle(home, away);
    }

    function test_settlementRejectsExpiredSignature() public {
        _fundAndPropose(vault, token);
        uint256 signatureDeadline = block.timestamp + 1;
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(vault, REPORT_HASH, signatureDeadline);
        vm.warp(signatureDeadline + 1);
        vm.expectRevert(MatchVault.SignatureExpired.selector);
        vault.settle(home, away);
    }

    function test_signatureDeadlineBoundaryAcceptsEqualAndRejectsPlusOne() public {
        uint256 signatureDeadline = block.timestamp + 1 days;
        _fundAndPropose(vault, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(vault, REPORT_HASH, signatureDeadline);

        vm.warp(signatureDeadline);
        vault.settle(home, away);
        assertTrue(vault.settled());

        MatchVault expiredVault = _deploy(address(token), block.timestamp + 7 days);
        _fundAndPropose(expiredVault, token);
        (home, away) = _signBoth(expiredVault, REPORT_HASH, signatureDeadline);
        vm.warp(signatureDeadline + 1);
        vm.expectRevert(MatchVault.SignatureExpired.selector);
        expiredVault.settle(home, away);
    }

    function test_settlementRejectsWrongNonce() public {
        _fundAndPropose(vault, token);
        uint256 signatureDeadline = block.timestamp + 1 days;
        bytes memory homeSig = _sign(homeKey, _digest(vault, REPORT_HASH, 1, signatureDeadline));
        bytes memory awaySig = _sign(awayKey, _digest(vault, REPORT_HASH, 0, signatureDeadline));
        MatchVault.Approval memory home =
            MatchVault.Approval(REPORT_HASH, 1, signatureDeadline, homeSig);
        MatchVault.Approval memory away =
            MatchVault.Approval(REPORT_HASH, 0, signatureDeadline, awaySig);

        vm.expectRevert(MatchVault.InvalidNonce.selector);
        vault.settle(home, away);
    }

    function test_settlementRejectsSwappedSignatures() public {
        _fundAndPropose(vault, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(vault, REPORT_HASH);
        vm.expectRevert(MatchVault.InvalidCaptain.selector);
        vault.settle(away, home);
    }

    function test_captainCanOpenDisputeWithReason() public {
        _fundAndPropose(vault, token);
        vm.expectEmit(true, true, true, true, address(vault));
        emit DisputeOpened(FIXTURE_ID, REPORT_HASH, REASON_HASH, homeCaptain);
        vm.prank(homeCaptain);
        vault.openDispute(REASON_HASH);
        assertTrue(vault.disputed());
    }

    function test_disputeRejectsUnauthorizedOrZeroReason() public {
        _fundAndPropose(vault, token);
        vm.expectRevert(MatchVault.Unauthorized.selector);
        vault.openDispute(REASON_HASH);

        vm.expectRevert(MatchVault.InvalidReasonHash.selector);
        vm.prank(awayCaptain);
        vault.openDispute(bytes32(0));
    }

    function test_disputeRequiresFundedReportAndCanOpenOnlyOnce() public {
        vm.expectRevert(MatchVault.InvalidState.selector);
        vm.prank(homeCaptain);
        vault.openDispute(REASON_HASH);

        _fund(vault, token);
        vm.expectRevert(MatchVault.InvalidState.selector);
        vm.prank(homeCaptain);
        vault.openDispute(REASON_HASH);

        _propose(vault);
        vm.prank(homeCaptain);
        vault.openDispute(REASON_HASH);
        vm.expectRevert(MatchVault.InvalidState.selector);
        vm.prank(awayCaptain);
        vault.openDispute(REASON_HASH);
    }

    function test_settlementWhileDisputedIsRejected() public {
        _fundAndPropose(vault, token);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(vault, REPORT_HASH);
        vm.prank(homeCaptain);
        vault.openDispute(REASON_HASH);
        vm.expectRevert(MatchVault.InvalidState.selector);
        vault.settle(home, away);
    }

    function test_organizerResolvesDisputeAfterDeadlineToReferee() public {
        _fundProposeAndDispute(vault, token);
        vm.warp(vault.disputeDeadline());
        vm.expectEmit(true, true, true, true, address(vault));
        emit DisputeResolved(FIXTURE_ID, REPORT_HASH, REASON_HASH, true, referee, FEE);
        vm.prank(organizer);
        vault.resolveDispute(true, REASON_HASH);
        assertTrue(vault.settled());
        assertEq(token.balanceOf(referee), FEE);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_organizerResolvesDisputeAfterDeadlineToRefund() public {
        _fundProposeAndDispute(vault, token);
        vm.warp(vault.disputeDeadline());
        vm.expectEmit(true, true, true, true, address(vault));
        emit DisputeResolved(FIXTURE_ID, REPORT_HASH, REASON_HASH, false, organizer, FEE);
        vm.prank(organizer);
        vault.resolveDispute(false, REASON_HASH);
        assertTrue(vault.refunded());
        assertEq(token.balanceOf(organizer), FEE);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_organizerResolutionAllowedUntilResolutionDeadlineExclusive() public {
        _fundProposeAndDispute(vault, token);
        vm.warp(vault.resolutionDeadline() - 1);

        vm.prank(organizer);
        vault.resolveDispute(false, REASON_HASH);

        assertTrue(vault.refunded());
        assertEq(token.balanceOf(organizer), FEE);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_organizerResolutionRejectedAtAndAfterResolutionDeadline() public {
        _fundProposeAndDispute(vault, token);
        vm.warp(vault.resolutionDeadline());
        vm.expectRevert(MatchVault.ResolutionWindowClosed.selector);
        vm.prank(organizer);
        vault.resolveDispute(false, REASON_HASH);

        vm.warp(vault.resolutionDeadline() + 1);
        vm.expectRevert(MatchVault.ResolutionWindowClosed.selector);
        vm.prank(organizer);
        vault.resolveDispute(false, REASON_HASH);
    }

    function test_disputeTimeoutFinalizerRejectsBeforeResolutionDeadline() public {
        _fundProposeAndDispute(vault, token);
        vm.warp(vault.resolutionDeadline() - 1);

        vm.expectRevert(MatchVault.ResolutionWindowOpen.selector);
        vault.finalizeDisputeTimeout();
    }

    function test_disputeTimeoutFinalizerRefundsOrganizerAtDeadlineForAnyCaller() public {
        _fundProposeAndDispute(vault, token);
        address caller = makeAddr("timeout caller");
        vm.warp(vault.resolutionDeadline());
        vm.expectEmit(true, true, true, true, address(vault));
        emit DisputeTimeoutRefunded(
            FIXTURE_ID, REPORT_HASH, TIMEOUT_REASON_HASH, caller, organizer, FEE
        );

        vm.prank(caller);
        vault.finalizeDisputeTimeout();

        assertTrue(vault.refunded());
        assertFalse(vault.settled());
        assertEq(token.balanceOf(organizer), FEE);
        assertEq(token.balanceOf(caller), 0);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_disputeTimeoutFinalizerWorksAfterDeadlineWhenOrganizerUnavailable() public {
        _fundProposeAndDispute(vault, token);
        vm.warp(vault.resolutionDeadline() + 30 days);

        vm.prank(makeAddr("independent finalizer"));
        vault.finalizeDisputeTimeout();

        assertTrue(vault.refunded());
        assertEq(token.balanceOf(organizer), FEE);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_disputeTimeoutFinalizerRejectsRepeatAndOtherFinalizedStates() public {
        _fundProposeAndDispute(vault, token);
        vm.warp(vault.resolutionDeadline());
        vault.finalizeDisputeTimeout();
        vm.expectRevert(MatchVault.InvalidState.selector);
        vault.finalizeDisputeTimeout();

        MatchVault resolvedVault = _deploy(address(token), block.timestamp + 1 days);
        _fundProposeAndDispute(resolvedVault, token);
        vm.warp(resolvedVault.disputeDeadline());
        vm.prank(organizer);
        resolvedVault.resolveDispute(true, REASON_HASH);
        vm.warp(resolvedVault.resolutionDeadline());
        vm.expectRevert(MatchVault.InvalidState.selector);
        resolvedVault.finalizeDisputeTimeout();

        MatchVault nonDisputedVault = _deploy(address(token), block.timestamp + 1 days);
        _fund(nonDisputedVault, token);
        vm.warp(nonDisputedVault.resolutionDeadline());
        vm.expectRevert(MatchVault.InvalidState.selector);
        nonDisputedVault.finalizeDisputeTimeout();
    }

    function test_resolutionRejectsBeforeDeadlineUnauthorizedAndNoDispute() public {
        _fundProposeAndDispute(vault, token);
        vm.expectRevert(MatchVault.DisputeWindowOpen.selector);
        vm.prank(organizer);
        vault.resolveDispute(true, REASON_HASH);

        vm.warp(vault.disputeDeadline());
        vm.expectRevert(MatchVault.Unauthorized.selector);
        vault.resolveDispute(true, REASON_HASH);

        MatchVault fresh = _deploy(address(token), block.timestamp + 1 days);
        vm.warp(fresh.disputeDeadline());
        vm.expectRevert(MatchVault.InvalidState.selector);
        vm.prank(organizer);
        fresh.resolveDispute(true, REASON_HASH);
    }

    function test_resolutionRejectsZeroReasonHash() public {
        _fundProposeAndDispute(vault, token);
        vm.warp(vault.disputeDeadline());
        vm.expectRevert(MatchVault.InvalidReasonHash.selector);
        vm.prank(organizer);
        vault.resolveDispute(true, bytes32(0));
    }

    function test_timeoutRefundsOrganizer() public {
        _fund(vault, token);
        vm.warp(vault.disputeDeadline());
        vm.expectEmit(true, true, false, true, address(vault));
        emit Refunded(FIXTURE_ID, organizer, FEE);
        vm.prank(organizer);
        vault.refund();
        assertTrue(vault.refunded());
        assertEq(token.balanceOf(organizer), FEE);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_timeoutRefundsStaleProposal() public {
        _fundAndPropose(vault, token);
        vm.warp(vault.disputeDeadline());
        vm.prank(organizer);
        vault.refund();
        assertTrue(vault.refunded());
    }

    function test_refundRejectsBeforeTimeoutUnauthorizedAndDisputed() public {
        _fund(vault, token);
        vm.expectRevert(MatchVault.DisputeWindowOpen.selector);
        vm.prank(organizer);
        vault.refund();

        vm.warp(vault.disputeDeadline());
        vm.expectRevert(MatchVault.Unauthorized.selector);
        vault.refund();

        MatchVault disputedVault = _deploy(address(token), block.timestamp + 1 days);
        _fundProposeAndDispute(disputedVault, token);
        vm.warp(disputedVault.disputeDeadline());
        vm.expectRevert(MatchVault.InvalidState.selector);
        vm.prank(organizer);
        disputedVault.refund();
    }

    function test_refundRejectsUnfundedVault() public {
        vm.warp(vault.disputeDeadline());
        vm.expectRevert(MatchVault.InvalidState.selector);
        vm.prank(organizer);
        vault.refund();
    }

    function test_outgoingFeeOnTransferRevertsSettlementAndState() public {
        FeeToken taxed = new FeeToken();
        MatchVault taxedVault = _deploy(address(taxed), block.timestamp + 7 days);
        _fundAndPropose(taxedVault, taxed);
        taxed.setTaxSender(address(taxedVault));
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(taxedVault, REPORT_HASH);

        vm.expectRevert(MatchVault.ExactTransferMismatch.selector);
        taxedVault.settle(home, away);
        assertFalse(taxedVault.settled());
        assertEq(taxedVault.nonces(homeCaptain), 0);
        assertEq(taxed.balanceOf(address(taxedVault)), FEE);
        assertEq(taxed.balanceOf(referee), 0);
    }

    function test_maliciousTokenCannotReenterFunding() public {
        ReentrantToken malicious = new ReentrantToken();
        MatchVault maliciousVault = _deploy(address(malicious), block.timestamp + 7 days);
        _prepareFunding(maliciousVault, malicious);
        malicious.configure(address(maliciousVault), abi.encodeCall(MatchVault.fund, ()));

        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        vm.prank(organizer);
        maliciousVault.fund();
        assertFalse(maliciousVault.funded());
        assertEq(malicious.balanceOf(address(maliciousVault)), 0);
    }

    function testFuzz_settlementConservesFixedFee(uint96 rawFee) public {
        uint256 fuzzFee = bound(uint256(rawFee), 1, type(uint96).max);
        MatchVault fuzzVault =
            _deployRaw(address(token), FIXTURE_ID, CONFIG_HASH, fuzzFee, block.timestamp + 1 days);
        token.mint(organizer, fuzzFee);
        vm.prank(organizer);
        token.approve(address(fuzzVault), fuzzFee);
        vm.prank(organizer);
        fuzzVault.fund();
        _propose(fuzzVault);
        (MatchVault.Approval memory home, MatchVault.Approval memory away) =
            _signBoth(fuzzVault, REPORT_HASH);
        fuzzVault.settle(home, away);

        assertEq(token.balanceOf(referee), fuzzFee);
        assertEq(token.balanceOf(address(fuzzVault)), 0);
        assertEq(token.balanceOf(organizer), 0);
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
