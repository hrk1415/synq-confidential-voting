// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PermissionType} from "./Types.sol";

/// @notice Minimal interface between the FHE Solidity library (the facade used by
///         application contracts) and the local mock FHE system contract.
/// @dev    In real Primus FHETransform this surface is split between the ACL contract,
///         the FHEExecutor contract and the KMS / SpaceBridge decryption verification.
interface IFHEVM {
    // ---------------------------------------------------------------------
    // Executor (homomorphic operations)
    // ---------------------------------------------------------------------

    /// @notice Verify an off-chain encrypted input and turn it into a usable handle.
    /// @param  handle  Opaque input handle produced by the client.
    /// @param  sender  Account that encrypted the input (bound into the ciphertext).
    /// @param  data    Ciphertext payload (in the mock: nonce || ciphertext).
    function verifyInputUint32(bytes32 handle, address sender, bytes calldata data) external returns (bytes32);

    /// @notice Homomorphic addition of two uint32 handles (wraps modulo 2^32).
    function fheAdd(bytes32 lhs, bytes32 rhs) external returns (bytes32);

    /// @notice Encrypted equality: returns an encrypted bool (uint32 handle == scalar).
    function fheEqUint32(bytes32 lhs, uint32 rhs) external returns (bytes32);

    /// @notice Encrypted ternary select: control != 0 ? ifTrue : ifFalse.
    function fheSelectUint32(bytes32 control, bytes32 ifTrue, bytes32 ifFalse) external returns (bytes32);

    /// @notice Trivial encryption (plaintext constant on-chain) -> usable handle.
    function trivialEncryptUint32(uint32 value) external returns (bytes32);

    // ---------------------------------------------------------------------
    // ACL
    // ---------------------------------------------------------------------

    function accessPolicy(bytes32 handle, address account, PermissionType pt) external;

    function makePubliclyDecryptable(bytes32 handle) external;

    function isAllowed(bytes32 handle, address account) external view returns (bool);

    function isPubliclyDecryptable(bytes32 handle) external view returns (bool);

    // ---------------------------------------------------------------------
    // Decryption proof verification (KMS threshold signature in Primus)
    // ---------------------------------------------------------------------

    /// @notice Reverts unless `decryptionProof` is a valid signature over
    ///         (handles, cleartexts) by the trusted decryption signer.
    function checkDecryptionProof(bytes32[] calldata handles, bytes calldata cleartexts, bytes calldata proof) external view;
}
