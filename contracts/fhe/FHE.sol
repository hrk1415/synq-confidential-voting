// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IFHEVM} from "./IFHEVM.sol";
import {PermissionType, FheType, ve_bool, ve_uint32, uve_uint32} from "./Types.sol";

/// @title FHE (mock-backed Primus-style library)
/// @notice Application contracts use the same primitives as Primus FHETransform's
///         `FHE.sol`: `fromUnverified`, `asVEUint32`, `add`, `eq`, `select`,
///         `accessPolicy`, `makePubliclyDecryptable`, `toBytes32`, `checkSignatures`.
/// @dev    Unlike Primus' library, this one talks to a single local MockFHEVM whose
///         address is stored in the calling contract's storage by `setFHEVM` (called
///         from `MockPrimusConfig`'s constructor). Swapping this directory for the real
///         the official Primus `fhe-contracts` package is the only change needed when deploying
///         to a supported network (BNB Testnet / BNB Mainnet / local Primus stack).
library FHE {
    /// @dev Storage slot holding the MockFHEVM address (ERC-7201-style namespaced slot).
    bytes32 private constant FHEVM_SLOT = 0x8f6e3b0a9a0b0b0d5b1a6f6b2d9c4a7e8f0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d;

    function setFHEVM(address vm) internal {
        require(vm != address(0), "FHE: zero coprocessor");
        bytes32 slot = FHEVM_SLOT;
        assembly {
            sstore(slot, vm)
        }
    }

    function _fhevm() private view returns (IFHEVM vm) {
        bytes32 slot = FHEVM_SLOT;
        address addr;
        assembly {
            addr := sload(slot)
        }
        require(addr != address(0), "FHE: coprocessor not set");
        vm = IFHEVM(addr);
    }

    // ---------------------------------------------------------------------
    // Input / trivial encryption
    // ---------------------------------------------------------------------

    /// @notice Convert an unverified client ciphertext into a verified `ve_uint32`
    ///         handle usable by the calling contract.
    /// @dev    In Primus this verifies the KMS/attestation payload and binds the input
    ///         to the user who encrypted it.
    function fromUnverified(uve_uint32 calldata input) internal returns (ve_uint32) {
        return ve_uint32.wrap(_fhevm().verifyInputUint32(input.handle, msg.sender, input.data));
    }

    /// @notice Trivial encryption of a plaintext constant (e.g. encrypted 0 or 1).
    function asVEUint32(uint32 value) internal returns (ve_uint32) {
        return ve_uint32.wrap(_fhevm().trivialEncryptUint32(value));
    }

    // ---------------------------------------------------------------------
    // Homomorphic operations
    // ---------------------------------------------------------------------

    /// @notice Encrypted addition. Uninitialized (zero) handles are treated as encrypted 0,
    ///         matching Primus' behaviour for `ve_uint32`.
    function add(ve_uint32 a, ve_uint32 b) internal returns (ve_uint32) {
        if (ve_uint32.unwrap(a) == bytes32(0)) a = asVEUint32(0);
        if (ve_uint32.unwrap(b) == bytes32(0)) b = asVEUint32(0);
        return ve_uint32.wrap(_fhevm().fheAdd(ve_uint32.unwrap(a), ve_uint32.unwrap(b)));
    }

    /// @notice Encrypted equality between an encrypted uint32 and a plaintext scalar.
    function eq(ve_uint32 a, uint32 b) internal returns (ve_bool) {
        return ve_bool.wrap(_fhevm().fheEqUint32(ve_uint32.unwrap(a), b));
    }

    /// @notice Encrypted ternary select: `control ? ifTrue : ifFalse`.
    /// @dev    This is the FHE replacement for `if` on encrypted data.
    function select(ve_bool control, ve_uint32 ifTrue, ve_uint32 ifFalse) internal returns (ve_uint32) {
        if (ve_uint32.unwrap(ifTrue) == bytes32(0)) ifTrue = asVEUint32(0);
        if (ve_uint32.unwrap(ifFalse) == bytes32(0)) ifFalse = asVEUint32(0);
        return ve_uint32.wrap(
            _fhevm().fheSelectUint32(ve_bool.unwrap(control), ve_uint32.unwrap(ifTrue), ve_uint32.unwrap(ifFalse))
        );
    }

    // ---------------------------------------------------------------------
    // ACL helpers (same signatures as Primus FHETransform)
    // ---------------------------------------------------------------------

    /// @notice Grant `account` Persistent (use) access to `value`.
    function accessPolicy(ve_uint32 value, address account) internal {
        _fhevm().accessPolicy(ve_uint32.unwrap(value), account, PermissionType.Persistent);
    }

    /// @notice Grant `account` a specific permission on `value`.
    function accessPolicy(ve_uint32 value, address account, PermissionType pt) internal {
        _fhevm().accessPolicy(ve_uint32.unwrap(value), account, pt);
    }

    /// @notice Make `value` decryptable by anyone (irreversible).
    function makePubliclyDecryptable(ve_uint32 value) internal {
        _fhevm().makePubliclyDecryptable(ve_uint32.unwrap(value));
    }

    /// @notice True if `account` may USE `value` in FHE operations.
    function isAllowed(ve_uint32 value, address account) internal view returns (bool) {
        return _fhevm().isAllowed(ve_uint32.unwrap(value), account);
    }

    /// @notice True if `value` has been made publicly decryptable.
    function isPubliclyDecryptable(ve_uint32 value) internal view returns (bool) {
        return _fhevm().isPubliclyDecryptable(ve_uint32.unwrap(value));
    }

    // ---------------------------------------------------------------------
    // Handles / decryption proof
    // ---------------------------------------------------------------------

    function toBytes32(ve_uint32 value) internal pure returns (bytes32) {
        return ve_uint32.unwrap(value);
    }

    function toBytes32(ve_bool value) internal pure returns (bytes32) {
        return ve_bool.unwrap(value);
    }

    /// @notice Verify KMS-signed cleartexts for `handles`. Reverts if the proof is
    ///         forged or the cleartexts do not match the handles.
    /// @dev    Synchronous on-chain verification; replaces the disabled async
    ///         `requestDecryption` callback pattern from older releases.
    function checkSignatures(bytes32[] memory handles, bytes memory cleartexts, bytes memory decryptionProof) internal view {
        _fhevm().checkDecryptionProof(handles, cleartexts, decryptionProof);
    }
}
