// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE} from "@primuslabs/fhe-contracts/contracts/lib/FHE.sol";
import {FHEConfig} from "@primuslabs/fhe-contracts/contracts/lib/Impl.sol";
import {ve_uint32} from "@primuslabs/fhe-contracts/contracts/core/EncryptedTypes.sol";

/// @notice The real Primus FHEExecutor on BNB Testnet (chainId 97) exposes
///         `chargeFee(address)` as its fee-manager entry point.
interface IFeeManager {
    function chargeFee(address user) external payable;
}

/// @notice Public-decryption verification contract used by Primus on 97.
///         Its address is returned by `FHEExecutor.getDecryptionAddress()`.
interface IPublicDecryption {
    function verifyPublicDecryptionEIP712KMSSignature(
        bytes32[] calldata handlesList,
        bytes calldata cleartexts,
        bytes calldata decryptionProof
    ) external returns (bool);
}

/// @notice ACL entry point used by `FHE.makePubliclyDecryptable` in the
///         current Primus release. The real package we depend on
///         (nc97-fhe-contracts version 0.1.0, aliased as the Primus
///         fhe-contracts package) predates the helper, so we call the same
///         ACL method directly.
interface IACLDecryption {
    function allowForDecryption(bytes32[] calldata handlesList) external;
}

/// @title PrimusConfig97
/// @notice Wires a contract to the real Primus system contracts deployed on
///         BNB Smart Chain Testnet (chainId 97) and provides the fee /
///         public-decryption helpers used by the current FHETransform API.
/// @dev    This is intentionally chain-97-only. It refuses to deploy on any
///         other chain so a Sepolia/local deployment can never silently point
///         at the wrong ACL/FHEExecutor.
contract PrimusConfig97 {
    /// @notice Real Primus ACL on BNB Testnet 97.
    address public constant ACL_ADDRESS = 0x73d8e6Aa72DFD64ADcdF388411A6EE3F3CFa98B5;

    /// @notice Real Primus FHEExecutor on BNB Testnet 97.
    address public constant FHE_EXECUTOR_ADDRESS = 0xfA1f2CF8B46BA9D0FCa7b6AD484dc69E4A0E1ceb;

    /// @notice Real Primus Decryption contract on BNB Testnet 97.
    /// @dev    Also discoverable via `FHEExecutor.getDecryptionAddress()`.
    address public constant DECRYPTION_ADDRESS = 0x979A0Ccee4546dCDd0234db28cFf1A06DE2eb4d7;

    constructor() {
        require(block.chainid == 97, "PrimusConfig97: BNB Testnet only (chainId 97)");

        // The legacy package calls this `setCoprocessor`; it is the same
        // namespaced FHE config slot used by the current `setFHEConfig`.
        FHE.setCoprocessor(
            FHEConfig({
                ACLAddress: ACL_ADDRESS,
                FHEExecutorAddress: FHE_EXECUTOR_ADDRESS,
                // The current Primus stack has no DecryptionOracle. The field
                // is unused by the library we depend on.
                DecryptionOracleAddress: address(0)
            })
        );
    }

    /// @notice Collect the FHE fee for the off-chain AlphaTrion computation.
    /// @dev    Mirrors the `chargeFee` modifier from the current Primus
    ///         `PrimusConfigBase`: the caller supplies the fee as `msg.value`.
    modifier chargeFee() {
        IFeeManager(FHE_EXECUTOR_ADDRESS).chargeFee{value: msg.value}(msg.sender);
        _;
    }

    /// @notice Mark one encrypted handle publicly decryptable.
    /// @dev    Current Primus implements `FHE.makePubliclyDecryptable` by
    ///         calling `IACL.allowForDecryption([handle])`.
    function _makePubliclyDecryptable(ve_uint32 value) internal {
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(value);
        IACLDecryption(ACL_ADDRESS).allowForDecryption(handles);
    }

    /// @notice Synchronously verify a KMS threshold signature over the
    ///         supplied handles and cleartexts. Reverts on a forged proof.
    function _checkDecryptionProof(
        bytes32[] memory handles,
        bytes memory cleartexts,
        bytes memory decryptionProof
    ) internal {
        bool valid = IPublicDecryption(DECRYPTION_ADDRESS).verifyPublicDecryptionEIP712KMSSignature(
            handles,
            cleartexts,
            decryptionProof
        );
        require(valid, "PrimusConfig97: invalid decryption proof");
    }
}
