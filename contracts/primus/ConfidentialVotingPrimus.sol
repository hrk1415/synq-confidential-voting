// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE} from "@primuslabs/fhe-contracts/contracts/lib/FHE.sol";
import {
    ve_bool,
    ve_uint32,
    uve_uint32
} from "@primuslabs/fhe-contracts/contracts/core/EncryptedTypes.sol";
import {PrimusConfig97} from "./PrimusConfig97.sol";

/// @title ConfidentialVotingPrimus
/// @notice Encrypted dispute voting + ACL on the real Primus FHETransform
///         stack on BNB Smart Chain Testnet (chainId 97).
/// @dev    The contract consumes encrypted `uve_uint32` inputs produced by the
///         real Primus fhetransform SDK, performs homomorphic tallies on the
///         real FHEExecutor, and verifies KMS public-decryption proofs in
///         `finalize`.
///
///         Vote options:
///           0 = release funds to freelancer
///           1 = refund client
///           2 = split
///         A malformed choice (anything else) is treated as an abstention.
contract ConfidentialVotingPrimus is PrimusConfig97 {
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

    /// @dev Reusable encrypted constants. Created lazily on the first dispute
    ///      to avoid paying for trivial encryption on every vote.
    ve_uint32 private _encZero;
    ve_uint32 private _encOne;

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

    /// @notice Open a confidential dispute vote. The admin pays the FHE fee
    ///         for the first-time encrypted-zero/one constants.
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

        if (!FHE.isInitialized(_encZero)) {
            _encZero = FHE.asVEUint32(0);
            _encOne = FHE.asVEUint32(1);
            FHE.accessPolicy(_encZero, address(this));
            FHE.accessPolicy(_encOne, address(this));
        }

        for (uint256 opt; opt < OPTION_COUNT; ++opt) {
            d.tallyHandles[opt] = FHE.toBytes32(_encZero);
        }

        emit DisputeCreated(disputeId, dealId, msg.sender, deadline, quorum, jurors);
    }

    /// @notice Cast an encrypted vote. The juror pays the FHE fee in tBNB.
    /// @param  encryptedChoice  `{handle, dataType, data}` produced by the
    ///         Primus SDK. `dataType` must be `PayloadType.ATTESTATION` (0).
    function vote(uint256 disputeId, uve_uint32 calldata encryptedChoice) external payable chargeFee {
        Dispute storage d = _disputes[disputeId];
        if (d.status == Status.Closed) revert AlreadyClosed();
        if (d.status == Status.Finalized) revert AlreadyFinalized();
        if (block.timestamp >= d.deadline) revert VotingEnded();
        if (!isJuror[disputeId][msg.sender]) revert NotJuror();
        if (hasVoted[disputeId][msg.sender]) revert AlreadyVoted();

        hasVoted[disputeId][msg.sender] = true;
        d.voteCount += 1;

        // `fromUnverified` returns a verified handle that this contract can
        // immediately consume in FHE operations. No extra persistent grant is
        // needed for an input that only lives for the duration of this call.
        ve_uint32 choice = FHE.fromUnverified(encryptedChoice);

        ve_uint32 incRelease = FHE.select(
            FHE.eq(choice, OPTION_RELEASE_TO_FREELANCER),
            _encOne,
            _encZero
        );
        ve_uint32 incRefund = FHE.select(
            FHE.eq(choice, OPTION_REFUND_CLIENT),
            _encOne,
            _encZero
        );
        ve_uint32 incSplit = FHE.select(
            FHE.eq(choice, OPTION_SPLIT),
            _encOne,
            _encZero
        );

        ve_uint32 releaseTally = FHE.add(ve_uint32.wrap(d.tallyHandles[0]), incRelease);
        ve_uint32 refundTally = FHE.add(ve_uint32.wrap(d.tallyHandles[1]), incRefund);
        ve_uint32 splitTally = FHE.add(ve_uint32.wrap(d.tallyHandles[2]), incSplit);

        // Every FHE operation returns a fresh handle: re-grant the contract
        // access to the new tallies so the next vote can keep updating them.
        FHE.accessPolicy(releaseTally, address(this));
        FHE.accessPolicy(refundTally, address(this));
        FHE.accessPolicy(splitTally, address(this));

        d.tallyHandles[0] = FHE.toBytes32(releaseTally);
        d.tallyHandles[1] = FHE.toBytes32(refundTally);
        d.tallyHandles[2] = FHE.toBytes32(splitTally);

        emit VoteCast(disputeId, msg.sender);
    }

    /// @notice Close voting and mark the current tallies publicly decryptable.
    /// @dev    Only ACL updates happen here; no FHE computation, so no fee.
    function closeVoting(uint256 disputeId) external {
        Dispute storage d = _disputes[disputeId];
        if (d.status == Status.Closed) revert AlreadyClosed();
        if (d.status == Status.Finalized) revert AlreadyFinalized();
        if (msg.sender != admin && block.timestamp < d.deadline) revert VotingStillOpen();

        d.status = Status.Closed;

        for (uint256 opt; opt < OPTION_COUNT; ++opt) {
            _makePubliclyDecryptable(ve_uint32.wrap(d.tallyHandles[opt]));
        }

        emit VotingClosed(disputeId, d.tallyHandles[0], d.tallyHandles[1], d.tallyHandles[2]);
    }

    /// @notice Verify KMS-signed tallies on-chain and settle the dispute.
    /// @param  cleartexts       `abi.encode(uint32 release, uint32 refund, uint32 split)`
    ///                          matching the order of `tallyHandles`.
    /// @param  decryptionProof  `decryptionProof` returned by `sdk.publicDecrypt`.
    function finalize(
        uint256 disputeId,
        bytes calldata cleartexts,
        bytes calldata decryptionProof
    ) external {
        Dispute storage d = _disputes[disputeId];
        if (d.status == Status.Open) revert VotingNotClosed();
        if (d.status == Status.Finalized) revert AlreadyFinalized();

        bytes32[] memory handles = new bytes32[](OPTION_COUNT);
        handles[0] = d.tallyHandles[0];
        handles[1] = d.tallyHandles[1];
        handles[2] = d.tallyHandles[2];

        // Synchronous on-chain verification of the KMS threshold signature.
        _checkDecryptionProof(handles, cleartexts, decryptionProof);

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
