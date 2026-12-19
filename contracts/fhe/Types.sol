// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Mirrors Primus FHETransform's PermissionType enum (IACL.sol).
/// @dev    Persistent : the account can keep USING the handle in later transactions.
///         Transient  : the account can use the handle only in the current transaction.
///         Decryptable: the account may DECRYPT the handle off-chain (it does not allow FHE ops).
enum PermissionType {
    Persistent,
    Transient,
    Decryptable
}

/// @notice Mirrors Primus FHETransform's PayloadType enum (EncryptedTypes.sol).
enum PayloadType {
    ATTESTATION,
    PROOF
}

/// @notice Subset of Primus FHETransform's FheType enum, only what this POC needs.
enum FheType {
    Bool,
    Uint8,
    Uint16,
    Uint32,
    Uint64,
    Uint128,
    Uint256
}

/// @notice Encrypted boolean handle (same shape as Primus' ve_bool).
type ve_bool is bytes32;

/// @notice Encrypted uint32 handle (same shape as Primus' ve_uint32).
type ve_uint32 is bytes32;

/// @notice Unverified encrypted input sent by a client (same layout as Primus' uve_uint32).
struct uve_uint32 {
    bytes32 handle;
    PayloadType dataType;
    bytes data;
}
