// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// ============================================================================
// REFERENCE ONLY - NOT COMPILED OR TESTED IN THIS POC
// ============================================================================
// This is the same ConfidentialVoting contract written against the real
// Primus FHETransform packages, following the API published at:
//   https://fhetransform.primuslabs.xyz/docs/
//
// Why it is kept outside `contracts/`:
//   * `@primuslabs/fhe-contracts` (the new package used by the current docs)
//     was not published on npm at the time of writing (`npm view` -> 404), and
//     the older `nc97-fhe-contracts` alias in the starter template still has
//     the deprecated async-decryption API instead of `makePubliclyDecryptable`
//     and `checkSignatures(bytes32[],bytes,bytes)`.
//   * So this file is a migration reference. Once Primus grants access to the
//     current package + SDK (and you deploy on BNB Testnet 97, BNB Mainnet 56,
//     or a local Primus stack - NOT Ethereum Sepolia, where only the contracts
//     are deployed but the hosted SDK is unsupported), diff this against
//     `contracts/ConfidentialVoting.sol` and compile it.
//
// Things that differ from the mock-backed contract:
//   1. Imports come from `@primuslabs/fhe-contracts`.
//   2. Inherits `PrimusConfig` (auto-selects ACL / FHEExecutor by chain id).
//   3. Functions that perform FHE operations are `payable` + `chargeFee`
//      (FHE work is paid in the chain's native token). Confirm the current fee
//      rules with Primus docs (`FHE Fees`); `createDispute` performs trivial
//      encryptions and `vote` performs real ops, so both are marked payable.
//   4. FHE operations are executed by the off-chain coprocessor (AlphaTrion).
//      Handles are returned immediately, but the ciphertext behind a handle is
//      filled in asynchronously: the client must wait for computation to settle
//      (see SDK) before requesting decryption.
//   5. `cleartexts` passed to `finalize` must be EXACTLY what the SDK's
//      `publicDecrypt` returns for the three handles. The example below assumes
//      it is `abi.encode(uint32 release, uint32 refund, uint32 split)` (96
//      bytes). Verify the layout with the real SDK and adjust `abi.decode` if
//      it returns a different tuple / byte order.
//   6. `FHE.checkSignatures` is synchronous on-chain verification; the old
//      `FHE.requestDecryption` callback flow is disabled in current Primus.
// ============================================================================

import {FHE, ve_uint32, uve_uint32} from "@primuslabs/fhe-contracts/contracts/lib/FHE.sol";
import {PrimusConfig} from "@primuslabs/fhe-contracts/contracts/config/PrimusConfig.sol";

/// @title ConfidentialVoting (Primus FHETransform reference)
contract ConfidentialVoting is PrimusConfig {
    uint32 public constant OPTION_RELEASE_TO_FREELANCER = 0;
    uint32 public constant OPTION_REFUND_CLIENT = 1;
    uint32 public constant OPTION_SPLIT = 2;
    uint256 public constant OPTION_COUNT = 3;
    uint256 private constant TALLY_BYTES_LENGTH = 96; // abi.encode(uint32, uint32, uint32)

    enum Status {
        Open,
        Closed,
        Finalized
    }

    enum Outcome {
        None,
        ReleaseToFreelancer,
        RefundClient,
        Split
    }

    struct Dispute {
        bytes32 dealId;
        uint64 deadline;
        uint32 quorum;
        uint32 voteCount;
        Status status;
        Outcome outcome;
        bytes32[3] tallyHandles; // [release, refund, split]
        uint32[3] finalTallies;
    }

    address public immutable admin;

    uint256 public disputeCount;
    mapping(uint256 => Dispute) private _disputes;
    mapping(uint256 => mapping(address => bool)) public isJuror;
    mapping(uint256 => mapping(address => bool)) public hasVoted;

    event DisputeCreated(
        uint256 indexed disputeId,
        bytes32 indexed dealId,
        address indexed creator,
        uint64 deadline,
        uint32 quorum,
        address[] jurors
    );
    event VoteCast(uint256 indexed disputeId, address indexed juror);
    event VotingClosed(
        uint256 indexed disputeId,
        bytes32 releaseTallyHandle,
        bytes32 refundTallyHandle,
        bytes32 splitTallyHandle
    );
    event DisputeFinalized(
        uint256 indexed disputeId,
        Outcome indexed outcome,
        uint32 releaseVotes,
        uint32 refundVotes,
        uint32 splitVotes
    );

    error NotAdmin();
    error InvalidDispute();
    error InvalidDeadline();
    error InvalidQuorum();
    error ZeroJuror();
    error DuplicateJuror();
    error NotJuror();
    error AlreadyVoted();
    error VotingEnded();
    error VotingStillOpen();
    error AlreadyClosed();
    error VotingNotClosed();
    error AlreadyFinalized();
    error InvalidTally();
    error QuorumNotMet();

    constructor(address admin_) {
        require(admin_ != address(0), "admin=0");
        admin = admin_;
    }

    /// @notice Open a confidential dispute vote. Admin pays FHE fees for the
    ///         encrypted-zero tally initialization.
    function createDispute(
        bytes32 dealId,
        address[] calldata jurors,
        uint64 deadline,
        uint32 quorum
    ) external payable chargeFee returns (uint256 disputeId) {
        if (msg.sender != admin) revert NotAdmin();
        if (deadline <= block.timestamp) revert InvalidDeadline();
        if (jurors.length == 0 || quorum == 0 || quorum > jurors.length) revert InvalidQuorum();

        disputeId = disputeCount++;
        Dispute storage d = _disputes[disputeId];
        d.dealId = dealId;
        d.deadline = deadline;
        d.quorum = quorum;
        d.status = Status.Open;

        for (uint256 i; i < jurors.length; ++i) {
            address juror = jurors[i];
            if (juror == address(0)) revert ZeroJuror();
            if (isJuror[disputeId][juror]) revert DuplicateJuror();
            isJuror[disputeId][juror] = true;
        }

        for (uint256 opt; opt < OPTION_COUNT; ++opt) {
            ve_uint32 zero = FHE.asVEUint32(0);
            FHE.accessPolicy(zero, address(this));
            d.tallyHandles[opt] = FHE.toBytes32(zero);
        }

        emit DisputeCreated(disputeId, dealId, msg.sender, deadline, quorum, jurors);
    }

    /// @notice Cast an encrypted vote. The juror pays the FHE fee in native token.
    function vote(uint256 disputeId, uve_uint32 calldata encryptedChoice) external payable chargeFee {
        Dispute storage d = _disputes[disputeId];
        if (d.status == Status.Closed) revert AlreadyClosed();
        if (d.status == Status.Finalized) revert AlreadyFinalized();
        if (block.timestamp >= d.deadline) revert VotingEnded();
        if (!isJuror[disputeId][msg.sender]) revert NotJuror();
        if (hasVoted[disputeId][msg.sender]) revert AlreadyVoted();

        hasVoted[disputeId][msg.sender] = true;
        d.voteCount += 1;

        ve_uint32 choice = FHE.fromUnverified(encryptedChoice);

        ve_uint32 incRelease = FHE.select(
            FHE.eq(choice, OPTION_RELEASE_TO_FREELANCER),
            FHE.asVEUint32(1),
            FHE.asVEUint32(0)
        );
        ve_uint32 incRefund = FHE.select(
            FHE.eq(choice, OPTION_REFUND_CLIENT),
            FHE.asVEUint32(1),
            FHE.asVEUint32(0)
        );
        ve_uint32 incSplit = FHE.select(
            FHE.eq(choice, OPTION_SPLIT),
            FHE.asVEUint32(1),
            FHE.asVEUint32(0)
        );

        ve_uint32 releaseTally = FHE.add(ve_uint32.wrap(d.tallyHandles[0]), incRelease);
        ve_uint32 refundTally = FHE.add(ve_uint32.wrap(d.tallyHandles[1]), incRefund);
        ve_uint32 splitTally = FHE.add(ve_uint32.wrap(d.tallyHandles[2]), incSplit);

        // Mandatory in Primus: every op returns a new handle, so re-grant access.
        FHE.accessPolicy(releaseTally, address(this));
        FHE.accessPolicy(refundTally, address(this));
        FHE.accessPolicy(splitTally, address(this));

        d.tallyHandles[0] = FHE.toBytes32(releaseTally);
        d.tallyHandles[1] = FHE.toBytes32(refundTally);
        d.tallyHandles[2] = FHE.toBytes32(splitTally);

        emit VoteCast(disputeId, msg.sender);
    }

    /// @notice Close voting and mark the current tallies publicly decryptable.
    /// @dev    Only ACL updates happen here; no FHE computation -> not payable.
    function closeVoting(uint256 disputeId) external {
        Dispute storage d = _disputes[disputeId];
        if (d.status == Status.Closed) revert AlreadyClosed();
        if (d.status == Status.Finalized) revert AlreadyFinalized();
        if (msg.sender != admin && block.timestamp < d.deadline) revert VotingStillOpen();

        d.status = Status.Closed;

        for (uint256 opt; opt < OPTION_COUNT; ++opt) {
            FHE.makePubliclyDecryptable(ve_uint32.wrap(d.tallyHandles[opt]));
        }

        emit VotingClosed(disputeId, d.tallyHandles[0], d.tallyHandles[1], d.tallyHandles[2]);
    }

    /// @notice Verify KMS-signed tallies on-chain and settle the dispute outcome.
    function finalize(uint256 disputeId, bytes calldata cleartexts, bytes calldata decryptionProof) external {
        Dispute storage d = _disputes[disputeId];
        if (d.status == Status.Open) revert VotingNotClosed();
        if (d.status == Status.Finalized) revert AlreadyFinalized();

        bytes32[] memory handles = new bytes32[](OPTION_COUNT);
        handles[0] = d.tallyHandles[0];
        handles[1] = d.tallyHandles[1];
        handles[2] = d.tallyHandles[2];

        // Synchronous on-chain verification of the KMS threshold signature.
        FHE.checkSignatures(handles, cleartexts, decryptionProof);

        if (cleartexts.length != TALLY_BYTES_LENGTH) revert InvalidTally();
        (uint32 releaseVotes, uint32 refundVotes, uint32 splitVotes) = abi.decode(
            cleartexts,
            (uint32, uint32, uint32)
        );

        uint256 validVotes = uint256(releaseVotes) + uint256(refundVotes) + uint256(splitVotes);
        if (validVotes > d.voteCount) revert InvalidTally();
        if (validVotes < d.quorum) revert QuorumNotMet();

        Outcome outcome;
        if (releaseVotes > refundVotes && releaseVotes > splitVotes) {
            outcome = Outcome.ReleaseToFreelancer;
        } else if (refundVotes > releaseVotes && refundVotes > splitVotes) {
            outcome = Outcome.RefundClient;
        } else {
            outcome = Outcome.Split;
        }

        d.status = Status.Finalized;
        d.outcome = outcome;
        d.finalTallies = [releaseVotes, refundVotes, splitVotes];

        emit DisputeFinalized(disputeId, outcome, releaseVotes, refundVotes, splitVotes);
    }

    function getDispute(uint256 disputeId) external view returns (Dispute memory) {
        if (disputeId >= disputeCount) revert InvalidDispute();
        return _disputes[disputeId];
    }

    function getTallyHandles(uint256 disputeId) external view returns (bytes32[3] memory) {
        if (disputeId >= disputeCount) revert InvalidDispute();
        return _disputes[disputeId].tallyHandles;
    }

    function getFinalTallies(uint256 disputeId) external view returns (uint32[3] memory) {
        if (disputeId >= disputeCount) revert InvalidDispute();
        return _disputes[disputeId].finalTallies;
    }

    function getOutcome(uint256 disputeId) external view returns (Outcome) {
        if (disputeId >= disputeCount) revert InvalidDispute();
        Dispute storage d = _disputes[disputeId];
        if (d.status != Status.Finalized) revert VotingNotClosed();
        return d.outcome;
    }
}
