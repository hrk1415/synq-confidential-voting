// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IFHEVM} from "../fhe/IFHEVM.sol";
import {PermissionType, FheType} from "../fhe/Types.sol";

/// @title MockFHEVM
/// @notice Local, offline stand-in for the Primus FHETransform system contracts
///         (ACL + FHEExecutor + KMS decryption verification) used by this POC.
///
/// @dev    ============================ SECURITY NOTICE ============================
///         THIS IS A TEST / DEMO BACKEND. IT IS NOT SECURE FHE.
///
///         * "Encryption" is a XOR stream cipher keyed by `encryptionKey`, which is
///           PUBLIC on-chain. It exists only so the demo can show that plaintext vote
///           choices never appear in transaction calldata, and so inputs can be bound
///           to the sender and consumed once (like an attestation).
///         * Ciphertext values are stored in plain Solidity storage (`_records`).
///         * `decryptionProof` is a single ECDSA signature by `decryptionSigner`,
///           not a real threshold-KMS signature.
///         * Transient permissions do NOT expire at the end of a transaction here.
///
///         What IS faithfully modelled:
///         * opaque bytes32 handles; every FHE operation returns a NEW handle;
///         * ACL per (handle, account) with Persistent / Transient / Decryptable;
///         * "use" (Persistent/Transient) is distinct from "decrypt" (Decryptable/public);
///         * only the handle owner (the contract that caused the handle to exist) can
///           grant permissions, and permissions never carry over to new handles;
///         * encrypted inputs are verified and consumed once, bound to the encrypting user;
///         * public decryption returns cleartexts + a signature that the application
///           contract checks synchronously on-chain (like `FHE.checkSignatures`).
///         ============================================================================
contract MockFHEVM is IFHEVM {
    // ACL permission bitmask
    uint8 private constant PERM_PERSISTENT = 1 << 0; // 1
    uint8 private constant PERM_TRANSIENT = 1 << 1; // 2
    uint8 private constant PERM_DECRYPTABLE = 1 << 2; // 4

    struct Record {
        uint256 value;
        FheType fheType;
        bool exists;
    }

    /// @notice Test-only symmetric key used by the mock client to "encrypt" inputs.
    bytes32 public immutable encryptionKey;

    /// @notice Account simulating the KMS threshold network's decryption signer.
    address public immutable decryptionSigner;

    uint256 private _nonce;

    mapping(bytes32 => Record) private _records;
    mapping(bytes32 => address) public handleOwner;
    mapping(bytes32 => mapping(address => uint8)) private _permissions;
    mapping(bytes32 => bool) private _publiclyDecryptable;
    mapping(bytes32 => bool) private _consumedInputs;

    event HandleCreated(bytes32 indexed handle, address indexed owner, FheType fheType, bytes32 op);
    event InputVerified(address indexed user, bytes32 indexed inputHandle, bytes32 resultHandle);
    event AccessPolicyUpdated(bytes32 indexed handle, address indexed account, PermissionType permission);
    event PubliclyDecryptable(bytes32 indexed handle);

    error MockFHE__UnknownHandle(bytes32 handle);
    error MockFHE__NotHandleOwner(bytes32 handle, address caller);
    error MockFHE__NotAllowed(bytes32 handle, address account);
    error MockFHE__InputAlreadyConsumed(bytes32 handle);
    error MockFHE__InvalidInputProof(bytes32 handle);
    error MockFHE__MalformedCiphertext();
    error MockFHE__EmptyHandles();
    error MockFHE__NotPubliclyDecryptable(bytes32 handle);
    error MockFHE__InvalidProofLength();
    error MockFHE__InvalidSignature();

    constructor(bytes32 encryptionKey_, address decryptionSigner_) {
        require(decryptionSigner_ != address(0), "MockFHEVM: zero signer");
        encryptionKey = encryptionKey_;
        decryptionSigner = decryptionSigner_;
    }

    // =====================================================================
    // Executor
    // =====================================================================

    /// @inheritdoc IFHEVM
    function verifyInputUint32(bytes32 handle, address sender, bytes calldata data) external returns (bytes32 result) {
        if (_consumedInputs[handle]) revert MockFHE__InputAlreadyConsumed(handle);
        if (data.length != 64) revert MockFHE__MalformedCiphertext();

        (bytes32 nonce, bytes32 ciphertext) = abi.decode(data, (bytes32, bytes32));

        // The handle commits to sender + ciphertext + type, so nobody can take someone
        // else's encrypted input or tamper with it. (Real Primus: KMS attestation.)
        bytes32 expectedHandle = keccak256(
            abi.encode("synq.mock-fhe.input", block.chainid, address(this), sender, FheType.Uint32, nonce, ciphertext)
        );
        if (expectedHandle != handle) revert MockFHE__InvalidInputProof(handle);

        uint256 mask = uint256(keccak256(abi.encode(encryptionKey, nonce)));
        uint256 plain = uint256(ciphertext) ^ mask;
        if (plain > type(uint32).max) revert MockFHE__MalformedCiphertext();

        _consumedInputs[handle] = true;

        // Result handle belongs to the calling contract (the application), NOT to the
        // user who submitted it. The user gets no decrypt right over the result.
        result = _newHandle(plain, FheType.Uint32, msg.sender, "verifyInput");
        emit InputVerified(sender, handle, result);
    }

    /// @inheritdoc IFHEVM
    function fheAdd(bytes32 lhs, bytes32 rhs) external returns (bytes32) {
        uint256 a = _useValue(lhs);
        uint256 b = _useValue(rhs);
        uint256 sum;
        unchecked {
            // uint32 wrap-around, matching FHE uint32 addition semantics
            sum = uint32(uint32(a) + uint32(b));
        }
        return _newHandle(sum, FheType.Uint32, msg.sender, "add");
    }

    /// @inheritdoc IFHEVM
    function fheEqUint32(bytes32 lhs, uint32 rhs) external returns (bytes32) {
        uint256 a = _useValue(lhs);
        return _newHandle(a == uint256(rhs) ? 1 : 0, FheType.Bool, msg.sender, "eq");
    }

    /// @inheritdoc IFHEVM
    function fheSelectUint32(bytes32 control, bytes32 ifTrue, bytes32 ifFalse) external returns (bytes32) {
        uint256 c = _useValue(control);
        uint256 t = _useValue(ifTrue);
        uint256 f = _useValue(ifFalse);
        return _newHandle(c != 0 ? t : f, FheType.Uint32, msg.sender, "select");
    }

    /// @inheritdoc IFHEVM
    function trivialEncryptUint32(uint32 value) external returns (bytes32) {
        return _newHandle(value, FheType.Uint32, msg.sender, "trivialEncrypt");
    }

    // =====================================================================
    // ACL
    // =====================================================================

    /// @inheritdoc IFHEVM
    /// @dev Only the current owner of the handle (the contract that created it) may
    ///      grant permissions. A newly created handle carries NO rights for anyone
    ///      except its owner's use right; previous grants do not carry over.
    function accessPolicy(bytes32 handle, address account, PermissionType pt) external {
        _requireHandleOwner(handle, msg.sender);
        if (account == address(0)) revert MockFHE__NotAllowed(handle, account);
        _permissions[handle][account] |= uint8(1 << uint8(pt));
        emit AccessPolicyUpdated(handle, account, pt);
    }

    /// @inheritdoc IFHEVM
    function makePubliclyDecryptable(bytes32 handle) external {
        _requireHandleOwner(handle, msg.sender);
        _publiclyDecryptable[handle] = true;
        emit PubliclyDecryptable(handle);
    }

    /// @inheritdoc IFHEVM
    /// @dev "Use" right = Persistent or Transient. Decryptable does NOT grant use.
    function isAllowed(bytes32 handle, address account) external view returns (bool) {
        return _canUse(handle, account);
    }

    /// @inheritdoc IFHEVM
    function isPubliclyDecryptable(bytes32 handle) external view returns (bool) {
        return _records[handle].exists && _publiclyDecryptable[handle];
    }

    /// @notice True if `account` may decrypt `handle` off-chain (Decryptable grant or public).
    function canDecrypt(bytes32 handle, address account) external view returns (bool) {
        return _canDecrypt(handle, account);
    }

    // =====================================================================
    // Mock decryption service
    // =====================================================================

    /// @notice Simulates `sdk.userDecrypt({ payloads: { handle, contractAddress } })`:
    ///         succeeds only when the caller has a Decryptable grant or the handle is public.
    function userDecrypt(bytes32 handle) external view returns (uint256) {
        _requireHandle(handle);
        if (!_canDecrypt(handle, msg.sender)) revert MockFHE__NotAllowed(handle, msg.sender);
        return _records[handle].value;
    }

    /// @notice Simulates the cleartext part of `sdk.publicDecrypt(handles)`.
    /// @return cleartexts ABI encoding of one `uint32` per handle, in the same order
    ///         (for N handles this is N * 32 bytes). Pass this to the application
    ///         contract exactly as returned; the contract ABI-decodes the values.
    /// @dev    The matching `decryptionProof` is produced off-chain by
    ///         `decryptionSigner.signMessage(getBytes(decryptionDigest(handles, cleartexts)))`.
    function publicCleartexts(bytes32[] calldata handles) public view returns (bytes memory cleartexts) {
        uint256 n = handles.length;
        if (n == 0) revert MockFHE__EmptyHandles();
        cleartexts = new bytes(n * 32);
        for (uint256 i; i < n; ++i) {
            bytes32 h = handles[i];
            _requireHandle(h);
            if (!_publiclyDecryptable[h]) revert MockFHE__NotPubliclyDecryptable(h);
            uint256 v = uint32(_records[h].value);
            assembly {
                mstore(add(add(cleartexts, 32), mul(i, 32)), v)
            }
        }
    }

    /// @notice Digest that `decryptionSigner` signs (as an EIP-191 personal message)
    ///         to authorise a set of publicly decryptable handles + cleartexts.
    function decryptionDigest(bytes32[] calldata handles, bytes calldata cleartexts) external view returns (bytes32) {
        return _digest(handles, cleartexts);
    }

    /// @inheritdoc IFHEVM
    function checkDecryptionProof(
        bytes32[] calldata handles,
        bytes calldata cleartexts,
        bytes calldata proof
    ) external view {
        if (handles.length == 0) revert MockFHE__EmptyHandles();
        bytes32 digest = _digest(handles, cleartexts);
        // ethers v6 `signer.signMessage(getBytes(digest))` signs the 32-byte digest
        // with the EIP-191 "Ethereum Signed Message" prefix.
        bytes32 ethSignedDigest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        address recovered = _recover(ethSignedDigest, proof);
        if (recovered != decryptionSigner) revert MockFHE__InvalidSignature();
    }

    // =====================================================================
    // Internal helpers
    // =====================================================================

    function _newHandle(uint256 value, FheType fheType, address owner, bytes32 op) private returns (bytes32 handle) {
        uint256 id = _nonce++;
        handle = keccak256(abi.encode("synq.mock-fhe.handle", block.chainid, address(this), id));
        _records[handle] = Record({value: value, fheType: fheType, exists: true});
        handleOwner[handle] = owner;
        // The handle owner (the calling contract) keeps the "use" right on its own
        // result. No other account's permissions are copied to this new handle.
        _permissions[handle][owner] |= PERM_PERSISTENT;
        emit HandleCreated(handle, owner, fheType, op);
    }

    function _requireHandle(bytes32 handle) private view {
        if (!_records[handle].exists) revert MockFHE__UnknownHandle(handle);
    }

    function _requireHandleOwner(bytes32 handle, address caller) private view {
        _requireHandle(handle);
        if (handleOwner[handle] != caller) revert MockFHE__NotHandleOwner(handle, caller);
    }

    /// @dev Read a handle's value on behalf of msg.sender, enforcing the "use" ACL.
    function _useValue(bytes32 handle) private view returns (uint256) {
        if (!_records[handle].exists) revert MockFHE__UnknownHandle(handle);
        if (!_canUse(handle, msg.sender)) revert MockFHE__NotAllowed(handle, msg.sender);
        return _records[handle].value;
    }

    function _canUse(bytes32 handle, address account) private view returns (bool) {
        uint8 perms = _permissions[handle][account];
        return (perms & (PERM_PERSISTENT | PERM_TRANSIENT)) != 0;
    }

    function _canDecrypt(bytes32 handle, address account) private view returns (bool) {
        if (_publiclyDecryptable[handle]) return true;
        return (_permissions[handle][account] & PERM_DECRYPTABLE) != 0;
    }

    function _digest(bytes32[] calldata handles, bytes calldata cleartexts) private view returns (bytes32) {
        return keccak256(
            abi.encode("synq.mock-fhe.decryption", block.chainid, address(this), handles, keccak256(cleartexts))
        );
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) revert MockFHE__InvalidProofLength();
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (v < 27) v += 27;
        if (v != 27 && v != 28) revert MockFHE__InvalidSignature();
        address signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert MockFHE__InvalidSignature();
        return signer;
    }
}
