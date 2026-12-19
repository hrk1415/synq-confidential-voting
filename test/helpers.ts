import { AbiCoder, getBytes, hexlify, keccak256, randomBytes, toBeHex } from "ethers";
import { ethers } from "hardhat";

/** FheType.Uint32 in contracts/fhe/Types.sol (Bool=0, Uint8=1, Uint16=2, Uint32=3, ...). */
export const FHE_TYPE_UINT32 = 3;

/** PayloadType.ATTESTATION in contracts/fhe/Types.sol. */
export const PAYLOAD_TYPE_ATTESTATION = 0;

export const abi = AbiCoder.defaultAbiCoder();

/**
 * Client-side stand-in for the FHE SDK encryptor.
 *
 * Produces `{ handle, dataType, data }` shaped exactly like Primus' `uve_uint32`.
 * The mock "encryption" is XOR with a keystream derived from the publicly readable
 * test key + a random nonce. It is NOT secure FHE - its only job is to keep the
 * plaintext choice out of calldata and to bind the ciphertext to its sender.
 */
export async function encryptVoteInput(value: number, sender: string, fhevmAddress: string, encryptionKey: string) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error("value must be a uint32");
  }
  const { chainId } = await ethers.provider.getNetwork();
  const nonce = hexlify(randomBytes(32));
  const mask = BigInt(keccak256(abi.encode(["bytes32", "bytes32"], [encryptionKey, nonce])));
  const ciphertext = toBeHex(BigInt(value) ^ mask, 32);
  const data = abi.encode(["bytes32", "bytes32"], [nonce, ciphertext]);
  const handle = keccak256(
    abi.encode(
      ["string", "uint256", "address", "address", "uint8", "bytes32", "bytes32"],
      ["synq.mock-fhe.input", chainId, fhevmAddress, sender, FHE_TYPE_UINT32, nonce, ciphertext]
    )
  );
  return { handle, dataType: PAYLOAD_TYPE_ATTESTATION, data };
}

/** Decode the mock ciphertext locally (test/demo helper only). */
export function decryptMockCiphertext(data: string, encryptionKey: string): number {
  const [nonce, ciphertext] = abi.decode(["bytes32", "bytes32"], data);
  const mask = BigInt(keccak256(abi.encode(["bytes32", "bytes32"], [encryptionKey, nonce])));
  return Number(BigInt(ciphertext) ^ mask);
}

/**
 * Simulates the KMS `publicDecrypt` service:
 *  1. the FHEVM returns the cleartexts for publicly decryptable handles;
 *  2. the trusted KMS signer signs the digest off-chain (ethers `signMessage`);
 *  3. the caller submits `cleartexts` + `proof` to `ConfidentialVoting.finalize`.
 */
export async function publicDecryptTallies(fhevm: any, kmsSigner: any, handles: string[]) {
  const cleartexts: string = await fhevm.publicCleartexts(handles);
  const digest: string = await fhevm.decryptionDigest(handles, cleartexts);
  const proof: string = await kmsSigner.signMessage(getBytes(digest));
  const [release, refund, split] = abi.decode(["uint32", "uint32", "uint32"], cleartexts);
  return {
    cleartexts,
    proof,
    digest,
    tallies: [Number(release), Number(refund), Number(split)] as [number, number, number],
  };
}
