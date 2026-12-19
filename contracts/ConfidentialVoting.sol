// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ve_uint32, uve_uint32} from "./fhe/FHE.sol";
import {MockPrimusConfig} from "./fhe/MockPrimusConfig.sol";

/// @title ConfidentialVoting
/// @notice Encrypted dispute-resolution voting with ACL for Synq-style deals
///         (primary/emergency resolver committee, jury, or community pool).
///
/// @dev    Flow:
///         1. admin (Synq dispute factory / governance) calls `createDispute` with the
///            deal id, whitelisted jurors, deadline and quorum.
///         2. Each juror encrypts their choice off-chain and submits it to `vote`.
///            The choice never appears in plaintext on-chain; the contract tallies it
///            homomorphically via `FHE.eq` + `FHE.select` + `FHE.add`.
///         3. After the deadline (anyone) or early (admin), `closeVoting` marks the
///            three encrypted tallies publicly decryptable so the result can be
///            revealed without revealing any individual vote.
///         4. Off-chain, anyone builds a KMS-signed public decryption for the tallies
///            and calls `finalize`, which verifies the proof on-chain with
///            `FHE.checkSignatures` before recording the outcome.
///
/// @dev    Voting options:
///           0 = ReleaseToFreelancer (freelancer wins)
///           1 = RefundClient         (client wins)
///           2 = Split                (also the fallback when there is no strict plurality)
///
/// @dev    Privacy boundary (honest):
///         * WHO voted and WHEN is public (addresses + timestamps in events/storage).
///         * THAT a vote happened and how many votes were cast is public (`voteCount`).
///         * WHAT each juror chose is encrypted until tally decryption, and with a
///           committee of 3 the final tally itself reveals individual votes. Use this
///           for larger juries / community pools where ballot privacy actually holds.
contract ConfidentialVoting is MockPrimusConfig {
    // ---------------------------------------------------------------------
    // Constants / types
    // ---------------------------------------------------------------------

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
        uint32 voteCount; // number of cast votes (including malformed choices)
        Status status;
        Outcome outcome;
        bytes32[3] tallyHandles; // [release, refund, split] - only handles are public
        uint32[3] finalTallies; // [release, refund, split] - filled at finalization
    }

    // ---------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------

    address public immutable admin;

    uint256 public disputeCount;
    mapping(uint256 => Dispute) private _disputes;
    mapping(uint256 => mapping(address => bool)) public isJuror;
    mapping(uint256 => mapping(address => bool)) public hasVoted;

    // ---------------------------------------------------------------------
    // Events / errors
    // ---------------------------------------------------------------------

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

    // ---------------------------------------------------------------------
    // Constructor
    // ---------------------------------------------------------------------

    /// @param fhevm  Address of the MockFHEVM (serves as ACL + executor + KMS mock).
    /// @param admin_ Synq dispute manager / governance allowed to open disputes and
    ///               close voting early.
    constructor(address fhevm, address admin_) MockPrimusConfig(fhevm) {
        require(admin_ != address(0), "admin=0");
        admin = admin_;
    }

    // ---------------------------------------------------------------------
    // Dispute lifecycle
    // ---------------------------------------------------------------------

    /// @notice Open a new confidential dispute vote.
    /// @param dealId   Synq deal identifier (e.g. NexotiqDeal id or keccak256 hash).
    /// @param jurors   Whitelisted voters, e.g. resolver committee members or a jury pool.
    /// @param deadline Unix timestamp after which voting can be closed by anyone.
    /// @param quorum   Minimum number of valid (well-formed) votes required to finalize.
    function createDispute(
        bytes32 dealId,
        address[] calldata jurors,
        uint64 deadline,
        uint32 quorum
    ) external returns (uint256 disputeId) {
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

        // Start every tally as an encrypted zero so there is always a handle to
        // decrypt at close time, even if nobody votes.
        for (uint256 opt; opt < OPTION_COUNT; ++opt) {
            ve_uint32 zero = FHE.asVEUint32(0);
            FHE.accessPolicy(zero, address(this)); // contract keeps Persistent use right
            d.tallyHandles[opt] = FHE.toBytes32(zero);
        }

        emit DisputeCreated(disputeId, dealId, msg.sender, deadline, quorum, jurors);
    }

    /// @notice Cast an encrypted vote. Eligibility and one-vote rules are enforced in
    ///         plaintext; the choice itself is processed only as ciphertext.
    /// @param encryptedChoice Client-encrypted choice (0, 1 or 2), produced by the FHE SDK.
    /// @dev   On real Primus, mark this function `payable` with the `chargeFee` modifier
    ///        (FHE operations are paid in the chain's native token).
    function vote(uint256 disputeId, uve_uint32 calldata encryptedChoice) external {
        Dispute storage d = _disputes[disputeId];
        if (d.status == Status.Closed) revert AlreadyClosed();
        if (d.status == Status.Finalized) revert AlreadyFinalized();
        if (block.timestamp >= d.deadline) revert VotingEnded();
        if (!isJuror[disputeId][msg.sender]) revert NotJuror();
        if (hasVoted[disputeId][msg.sender]) revert AlreadyVoted();

        // Public plaintext checks / bookkeeping.
        hasVoted[disputeId][msg.sender] = true;
        d.voteCount += 1;

        // Verify the encrypted input and get an encrypted handle usable by the contract.
        // The juror receives NO decrypt right over this handle or over the tallies.
        ve_uint32 choice = FHE.fromUnverified(encryptedChoice);

        // Homomorphic one-hot encoding of the choice. No branch depends on encrypted data.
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

        // Homomorphic tally update from the previously stored handles.
        ve_uint32 releaseTally = FHE.add(ve_uint32.wrap(d.tallyHandles[0]), incRelease);
        ve_uint32 refundTally = FHE.add(ve_uint32.wrap(d.tallyHandles[1]), incRefund);
        ve_uint32 splitTally = FHE.add(ve_uint32.wrap(d.tallyHandles[2]), incSplit);

        // Every FHE operation returns a NEW handle and ACL grants do NOT carry over.
        // Re-grant the contract use access to the new tally handles. (On Primus this is
        // mandatory; the mock also auto-grants the caller's own result, so this line is
        // deliberately kept to mirror production code.)
        FHE.accessPolicy(releaseTally, address(this));
        FHE.accessPolicy(refundTally, address(this));
        FHE.accessPolicy(splitTally, address(this));

        d.tallyHandles[0] = FHE.toBytes32(releaseTally);
        d.tallyHandles[1] = FHE.toBytes32(refundTally);
        d.tallyHandles[2] = FHE.toBytes32(splitTally);

        // Note: no choice/handle in the event - only the fact that this juror voted.
        emit VoteCast(disputeId, msg.sender);
    }

    /// @notice Close voting and make the three tallies publicly decryptable.
    ///         Callable by the admin at any time, or by anyone once the deadline passed.
    function closeVoting(uint256 disputeId) external {
        Dispute storage d = _disputes[disputeId];
        if (d.status == Status.Closed) revert AlreadyClosed();
        if (d.status == Status.Finalized) revert AlreadyFinalized();
        if (msg.sender != admin && block.timestamp < d.deadline) revert VotingStillOpen();

        d.status = Status.Closed;

        // Public decryption applies to the CURRENT tally handles. No further FHE ops
        // are allowed on them after this point (voting is closed).
        for (uint256 opt; opt < OPTION_COUNT; ++opt) {
            FHE.makePubliclyDecryptable(ve_uint32.wrap(d.tallyHandles[opt]));
        }

        emit VotingClosed(disputeId, d.tallyHandles[0], d.tallyHandles[1], d.tallyHandles[2]);
    }

    /// @notice Record the outcome using KMS-signed cleartexts for the three tallies.
    /// @param  cleartexts      ABI encoding of (uint32 release, uint32 refund, uint32 split),
    ///                         as returned by the SDK's publicDecrypt for the three handles.
    /// @param  decryptionProof KMS threshold-signature bundle over (handles, cleartexts).
    /// @dev    Anyone can call this; the signature is what makes the cleartexts trustworthy.
    ///         The `Finalized` flag is the replay protection: the function can succeed once.
    function finalize(uint256 disputeId, bytes calldata cleartexts, bytes calldata decryptionProof) external {
        Dispute storage d = _disputes[disputeId];
        if (d.status == Status.Open) revert VotingNotClosed();
        if (d.status == Status.Finalized) revert AlreadyFinalized();

        // Handles come from storage, never from the caller.
        bytes32[] memory handles = new bytes32[](OPTION_COUNT);
        handles[0] = d.tallyHandles[0];
        handles[1] = d.tallyHandles[1];
        handles[2] = d.tallyHandles[2];

        // Reverts unless the proof is a valid KMS signature over exactly these handles
        // and these cleartexts. A forged or swapped tally cannot pass.
        FHE.checkSignatures(handles, cleartexts, decryptionProof);

        if (cleartexts.length != TALLY_BYTES_LENGTH) revert InvalidTally();
        (uint32 releaseVotes, uint32 refundVotes, uint32 splitVotes) = abi.decode(
            cleartexts,
            (uint32, uint32, uint32)
        );

        uint256 validVotes = uint256(releaseVotes) + uint256(refundVotes) + uint256(splitVotes);
        // Defense in depth: a valid decryption of the tally can never exceed cast votes.
        if (validVotes > d.voteCount) revert InvalidTally();
        // Malformed encrypted choices (e.g. option 7) increment none of the tallies, so
        // quorum is checked against valid votes only.
        if (validVotes < d.quorum) revert QuorumNotMet();

        Outcome outcome;
        if (releaseVotes > refundVotes && releaseVotes > splitVotes) {
            outcome = Outcome.ReleaseToFreelancer;
        } else if (refundVotes > releaseVotes && refundVotes > splitVotes) {
            outcome = Outcome.RefundClient;
        } else {
            // Tie (including three-way tie) falls back to Split. Change per product rules.
            outcome = Outcome.Split;
        }

        d.status = Status.Finalized;
        d.outcome = outcome;
        d.finalTallies = [releaseVotes, refundVotes, splitVotes];

        emit DisputeFinalized(disputeId, outcome, releaseVotes, refundVotes, splitVotes);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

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
