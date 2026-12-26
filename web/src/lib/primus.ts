import { ethers } from "ethers";
import type { BytesHex } from "@primuslabs/fhetransform-sdk";

export type EncryptedChoiceInput = {
  handle: string;
  dataType: number;
  data: string;
};

function asBytesHex(value: string): BytesHex {
  return (value.startsWith("0x") ? value : `0x${value}`) as BytesHex;
}

/**
 * Encrypt a discrete vote choice (0, 1, or 2) with Primus FHETransformSDK
 * and estimate the on-chain FHE execution fee for `vote()`.
 */
export async function encryptVoteChoice(params: {
  provider: ethers.Provider;
  signer: ethers.Signer;
  contractAddress: string;
  userAddress: string;
  choice: number;
  chainId: number;
}): Promise<{ encryptedChoice: EncryptedChoiceInput; fee: bigint }> {
  const { provider, signer, contractAddress, userAddress, choice, chainId } = params;
  const { FheTransformSDK, FheType } = await import("@primuslabs/fhetransform-sdk");
  const sdk = new FheTransformSDK({ provider, signer });

  const enc = await sdk.encrypt({
    payloads: { value: choice, fheType: FheType.ve_uint32 },
    contractAddress: asBytesHex(contractAddress),
    userAddress: asBytesHex(userAddress),
  });

  const ev = enc.encryptedValues;
  const inputProof = ev?.data ?? enc.inputProof;
  if (!ev?.handle || !inputProof) {
    throw new Error("Primus SDK encrypt returned incomplete data.");
  }

  let fee = ethers.parseEther("0.000936");
  try {
    const est = await sdk.estimateFheFee(contractAddress, "vote", BigInt(chainId));
    if (est?.totalFee && est.totalFee > 0n) {
      fee = est.totalFee;
    }
  } catch {
    // Fallback to standard BNB Testnet 97 vote FHE fee if estimator is unavailable.
  }

  return {
    encryptedChoice: {
      handle: ev.handle,
      dataType: 0, // PayloadType.ATTESTATION
      data: inputProof,
    },
    fee,
  };
}

/**
 * Request public decryption of the 3 tally handles via Primus Jazz + KMS,
 * returning ABI-encoded cleartexts and the KMS signature proof for `finalize()`.
 */
export async function decryptTallies(params: {
  provider: ethers.Provider;
  signer: ethers.Signer;
  tallyHandles: [string, string, string];
}): Promise<{
  cleartexts: string;
  decryptionProof: string;
  tallies: [number, number, number];
}> {
  const { provider, signer, tallyHandles } = params;
  const { FheTransformSDK } = await import("@primuslabs/fhetransform-sdk");
  const sdk = new FheTransformSDK({ provider, signer });

  const dec = await sdk.publicDecrypt({
    payloads: tallyHandles.map((h) => asBytesHex(h)),
  });
  const plaintexts = Array.isArray(dec.plaintexts) ? dec.plaintexts : [dec.plaintexts];
  if (plaintexts.length < 3 || !dec.decryptionProof) {
    throw new Error("Primus SDK publicDecrypt returned incomplete tally data.");
  }

  const values = plaintexts.slice(0, 3).map((p) => Number(p.value));
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const cleartexts = coder.encode(["uint32", "uint32", "uint32"], [values[0], values[1], values[2]]);

  return {
    cleartexts,
    decryptionProof: dec.decryptionProof,
    tallies: [values[0], values[1], values[2]],
  };
}
