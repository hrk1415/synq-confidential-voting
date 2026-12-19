// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE} from "./FHE.sol";

/// @title MockPrimusConfig
/// @notice Local stand-in for Primus' `PrimusConfig`. Instead of auto-selecting the
///         system contract addresses from `block.chainid`, it wires the FHE library to
///         the MockFHEVM deployed alongside the application contract.
abstract contract MockPrimusConfig {
    constructor(address fhevm) {
        FHE.setFHEVM(fhevm);
    }
}
