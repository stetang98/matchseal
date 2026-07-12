// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MatchVault} from "../src/MatchVault.sol";
import {MatchVaultTestBase} from "./MatchVaultTestBase.sol";
import {FeeToken} from "./mocks/FeeToken.sol";
import {ReentrantToken} from "./mocks/ReentrantToken.sol";

contract MatchVaultTest is MatchVaultTestBase {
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
}
