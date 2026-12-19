# Synq — Confidential Dispute Voting + ACL (Standalone POC)

> **বাংলা সারসংক্ষেপ:** এটি Synq-এর dispute resolution-এর জন্য একটা স্ট্যান্ডঅ্যালোন Hardhat POC।
> জুরি/কমিটির ভোটের **choice এনক্রিপ্টেড অবস্থায়** কন্ট্রাক্টে যায়, টালি FHE অপারেশন
> (`eq` → `select` → `add`) দিয়ে এনক্রিপ্টেড অবস্থাতেই হিসাব হয়, আর ACL ঠিক করে কে কোন
> handle **ব্যবহার** করতে পারবে বনাম কে **ডিক্রিপ্ট** করতে পারবে। ভোট শেষ হলে শুধু তিনটা
> aggregate tally handle publicly decryptable করা হয়; KMS-স্টাইল সাইন করা cleartext + proof
> `checkSignatures` দিয়ে on-chain যাচাই করে বিজয়ী ঠিক হয়। এখানে FHE ব্যাকএন্ড হিসেবে
> **লোকাল মক** (`MockFHEVM`) ব্যবহার করা হয়েছে — আসল Primus টুলকিট নয় — তাই এটা ডেমো/POC,
> প্রোডাকশনের জন্য নয়। আসল Primus-এ নেওয়ার ধাপ নিচে দেওয়া আছে। ১৬টা টেস্ট পাস করে এবং
> `npm run demo` পুরো ফ্লো প্রিন্ট করে।

---

## 1. What this POC shows

- A Synq-style dispute (`dealId`, whitelisted jurors, deadline, quorum) with three outcomes:
  - `0` = **ReleaseToFreelancer**
  - `1` = **RefundClient**
  - `2` = **Split** (also the fallback when there is no strict plurality)
- **Jurors' votes are encrypted.** Eligibility (`isJuror`), one-vote-per-juror (`hasVoted`),
  and the time window are enforced in plaintext; the *choice* is never decrypted on-chain.
- **Homomorphic tallying** without any branch on encrypted data:
  ```solidity
  ve_uint32 choice = FHE.fromUnverified(encryptedChoice);
  ve_uint32 incRelease = FHE.select(FHE.eq(choice, 0), FHE.asVEUint32(1), FHE.asVEUint32(0));
  ...
  ve_uint32 releaseTally = FHE.add(ve_uint32.wrap(d.tallyHandles[0]), incRelease);
  FHE.accessPolicy(releaseTally, address(this)); // new handle => re-apply ACL
  ```
- **ACL**:
  - Every FHE op returns a **new** handle; permissions never carry over to new handles.
  - The voting contract gets `Persistent` ("use") access to its tally handles, and **no**
    decrypt right (`Persistent`/`Transient` ≠ `Decryptable`).
  - Jurors and outsiders get **no** `Persistent`, `Decryptable`, or public access while voting
    is open; `userDecrypt` and `publicDecrypt` both refuse.
  - Only the handle owner (the voting contract) can call `accessPolicy` /
    `makePubliclyDecryptable`; a juror cannot grant themselves access.
- **Closing & reveal:** after the deadline anyone (or the admin early) calls `closeVoting`,
  which marks the three current tally handles publicly decryptable. Only aggregate tallies
  become readable; there is no per-juror ballot stored anywhere.
- **Synchronous on-chain finalization:** the client submits `cleartexts` + `decryptionProof`
  from the KMS-style public decryption; `finalize` calls `FHE.checkSignatures(handles,
  cleartexts, proof)` **before** trusting any number, checks quorum on valid votes, computes
  the outcome deterministically, and uses `status == Finalized` as replay protection.
- **Malformed choices are abstentions:** an encrypted value like `7` matches none of the three
  options, increments no tally, and earns no quorum credit (quorum is checked against the
  decrypted sum of tallies).

## 2. Honest security note — this mock is NOT secure FHE

`contracts/mocks/MockFHEVM.sol` is a local stand-in for Primus' ACL + FHEExecutor + KMS. It is
offline and deterministic so the whole flow runs on plain Hardhat, but:

| Concern | Real Primus FHETransform | This POC (mock) |
|---|---|---|
| Encryption | TFHE via Wasm SDK + KMS attestation | XOR keystream from a **public** test key + nonce |
| Calldata privacy | real ciphertext | ciphertext hides the choice, but the key is on-chain |
| Computation | off-chain AlphaTrion coprocessor, async handles | synchronous in-contract plaintext math |
| Storage | FHE ciphertexts / handles | handles + plaintext in a `private` mapping (node can read) |
| ACL | on-chain ACL contract | modelled per-handle: owner, `Persistent` / `Transient` / `Decryptable`, public flag |
| Transient grants | expire at end of tx (transient storage) | **do not expire** (not relied on by the app) |
| Decryption proof | threshold KMS signature + SpaceBridge | single ECDSA signer (`decryptionSigner`) |

What **is** faithfully modelled: opaque `bytes32` handles, new handle per operation, ACL
ownership and non-inheritance, "use" vs "decrypt" rights, sender-bound single-use encrypted
inputs, public-decryptable handles, cleartext+proof submission, and synchronous proof
verification on-chain.

Everything that is application logic — the voting contract, ACL usage pattern, input binding
check, replay protection, quorum and tie rules — is written to mirror the real Primus API.

## 3. Quick start

Requires Node.js 20+.

```bash
npm install
npx hardhat compile
npx hardhat test     # 16 passing
npm run demo         # full end-to-end walkthrough on the in-process Hardhat network
```

`npm run demo` deploys the mock system + `ConfidentialVoting`, opens a 5-juror dispute
(quorum 3), casts encrypted votes `[0, 0, 1, 2]` (+ 1 abstention), shows ACL rejecting
decryption before close, closes voting, builds the KMS-style public decryption
(`tallies = [2, 1, 1]`), rejects tampered cleartexts, finalizes as
`ReleaseToFreelancer`, and rejects a replay.

## 4. End-to-end flow

```
Juror wallet                         ConfidentialVoting                     MockFHEVM (ACL + Executor + KMS)
    |  encrypt(choice) -> uve_uint32 {handle, dataType, data}
    |------------------------------------ vote(disputeId, encryptedChoice) --------->|
    |                                        |  plaintext checks: isJuror, !hasVoted,   |
    |                                        |  before deadline                         |
    |                                        |-- FHE.fromUnverified ------------------>| verify sender-bound input, consume once,
    |                                        |                                         | create handle owned by contract
    |                                        |-- FHE.eq(choice, 0/1/2) --------------->| new bool handles
    |                                        |-- FHE.select(eq, 1, 0) ---------------->| new uint32 handles (one-hot)
    |                                        |-- FHE.add(tally, inc) ----------------->| new tally handles
    |                                        |-- FHE.accessPolicy(newTally, this) ---->| Persistent use right
    |                                        |  store new handles in Dispute           |
    |                                                                                  |
anyone/keeper
    |-- after deadline (or admin early): closeVoting(disputeId) --------------------->|
    |                                        |-- FHE.makePubliclyDecryptable(tally_i)->| public decrypt flag
    |                                        |                                         |
    |  publicDecrypt(tallyHandles) -> cleartexts + decryptionProof (off-chain, KMS)
    |-- finalize(disputeId, cleartexts, decryptionProof) ----------------------------->|
    |                                        |-- FHE.checkSignatures(handles,          | verify threshold/ECDSA
    |                                        |     cleartexts, proof) ---------------->| signature over exact data
    |                                        |-- checks validVotes <= voteCount        |
    |                                        |-- checks validVotes >= quorum           |
    |                                        |-- outcome = strict plurality or Split   |
    |                                        |-- status = Finalized (replay guard)     |
```

### Ordering rule

`closeVoting` marks the **current** tally handles public. Because every vote produces new
handles, no vote is allowed after close (`AlreadyClosed`), so the public handles can never
become stale. If you later add a "cancel / re-open" feature, make sure it creates new handles
and re-applies ACL policies instead of reviving old ones.

### Quorum & tie rules (change per product needs)

- Quorum is met when `releaseVotes + refundVotes + splitVotes >= quorum` — i.e. only
  well-formed votes count. Cast votes (`voteCount`) includes malformed ones and is public.
- Strict plurality wins: `release > refund && release > split` → freelancer; symmetric for
  refund; everything else (2-way tie, 3-way tie) → **Split** fallback.
- Admin may close early (e.g. once all jurors voted); anyone may close once `block.timestamp >=
  deadline`. Finalization is permissionless: the signed tallies are the authority.

## 5. Project layout

```
synq-confidential-voting/
├── contracts/
│   ├── ConfidentialVoting.sol        # app logic: disputes, encrypted voting, close, finalize
│   ├── fhe/
│   │   ├── Types.sol                 # PermissionType, ve_uint32, ve_bool, uve_uint32
│   │   ├── IFHEVM.sol                # executor + ACL + proof-check interface
│   │   ├── FHE.sol                   # Primus-style library facade (same function names)
│   │   └── MockPrimusConfig.sol      # wires the library to MockFHEVM
│   └── mocks/
│       └── MockFHEVM.sol             # local mock: ACL + ops + ECDSA "KMS" proof verifier
├── test/
│   ├── helpers.ts                    # mock encryptor, local decrypt, publicDecrypt builder
│   └── ConfidentialVoting.test.ts    # 16 tests
├── scripts/
│   └── demo.ts                       # runnable end-to-end walkthrough
├── primus/
│   └── ConfidentialVoting.primus.sol # UNCOMPILED reference draft for real Primus
├── hardhat.config.ts
├── package.json
└── tsconfig.json
```

## 6. Mapping to real Primus FHETransform

| POC (mock) | Real Primus FHETransform | Notes |
|---|---|---|
| `FHE.fromUnverified(uve_uint32)` | `FHE.fromUnverified(uve_uint32)` | same name/shape; real call verifies KMS attestation |
| `FHE.asVEUint32`, `FHE.eq`, `FHE.select`, `FHE.add`, `FHE.toBytes32` | same | real handles are resolved asynchronously by AlphaTrion |
| `FHE.accessPolicy(value, account[, PermissionType])` | same (also `ve_bool` overloads) | Persistent is default; `Decryptable` only grants decryption |
| `FHE.makePubliclyDecryptable(value)` | same | calls ACL `allowForDecryption` |
| `MockFHEVM.userDecrypt(handle)` | `sdk.userDecrypt({ payloads: { handle, contractAddress } })` | Decryptable grant or public required |
| `publicCleartexts(handles)` + `kmsSigner.signMessage(digest)` | `sdk.publicDecrypt(...)` returning `cleartexts` + `decryptionProof` | KMS threshold signature; no signer needed on client |
| `FHE.checkSignatures(handles, cleartexts, proof)` | `FHE.checkSignatures(bytes32[] handlesList, bytes cleartexts, bytes decryptionProof)` | synchronous; reverts on forged/mismatched data |
| `MockPrimusConfig(address fhevm)` | `PrimusConfig` (no args) | auto-selects ACL/Executor by `block.chainid` |
| no fees | `payable` + `chargeFee` / `chargeFeeWith` | FHE ops are paid in native token |
| sync mock ops | async off-chain compute | wait for computation to settle before decrypting |
| old async callbacks | disabled (`requestDecryption*` are stubs) | do **not** build on callbacks |

### Moving this POC to real Primus (BNB Testnet 97)

1. **Get access to current packages.** The docs' package `@primuslabs/fhe-contracts` is not
   on public npm right now (`npm view` → 404); the starter template's alias
   `nc97-fhe-contracts@0.1.0` has the older API (`requestDecryption` callback style and a
   stub `_verifySignatures` that returns `true`). Ask Primus for the current
   `fhe-contracts` + `fhetransform-sdk` access before writing production code.
2. **Pick a supported network.** Hosted SDK encryption/decryption is supported on BNB Mainnet
   (56), BNB Testnet (97), and local (31337). Sepolia (11155111) is contract-only for
   FHETransform, so the full flow cannot be demoed there.
3. **Swap the FHE layer.** Replace `contracts/fhe/*` + `contracts/mocks/*` imports with the
   real package, inherit `PrimusConfig`, and start from `primus/ConfidentialVoting.primus.sol`.
4. **Add fees.** Mark functions that perform FHE work (`createDispute` because of the
   encrypted-zero init, and `vote`) as `payable` with `chargeFee`. Confirm the exact fee
   handling for `closeVoting` / decryption in the current FHE Fees docs.
5. **Replace the client helpers.**
   - `encryptVoteInput(...)` → real SDK encryptor producing `{ handle, dataType, data }`.
   - `publicDecryptTallies(...)` → real SDK `publicDecrypt` for the 3 handles, returning
     `cleartexts` + `decryptionProof`.
   - Check the exact `cleartexts` layout returned for 3 handles. `finalize` assumes
     `abi.encode(uint32 release, uint32 refund, uint32 split)` (96 bytes); adjust
     `TALLY_BYTES_LENGTH` and the `abi.decode` types if the SDK returns another layout.
   - On `vote`, send enough native token for `chargeFee`; handle fee estimation/refunds.
6. **Handle async computation.** In Primus, result handles return immediately but real
   ciphertext fills in after off-chain coprocessor work. After the last vote tx, wait until
   the computation is settled before `closeVoting`/decryption (use the SDK status query /
   events per current docs).
7. **Test on BNB Testnet 97** with a small jury before touching Synq's Sepolia deployment.

## 7. How this plugs into Synq

- **Where it fits:** Synq's dispute lifecycle (`Resolution Proposed` → `Final Review` →
  `ResolutionExecuted`, with primary/emergency resolver committees). `createDispute` maps a
  Synq deal id (e.g. the `NexotiqDeal` id or a `keccak256` of it) to a confidential vote.
- **Jurors:** the whitelist can be the 2-of-3 resolver committee today or a larger jury /
  community pool tomorrow (quorum and deadline are parameters).
- **Escrow settlement:** after `finalize`, a Synq settlement function (or keeper) reads
  `getOutcome(disputeId)` / `getFinalTallies(disputeId)` and executes the existing
  release/refund/split path. You can restrict `finalize` to a Synq resolver executor role,
  or leave it permissionless as here — the KMS proof already authenticates the numbers.
- **Front-end:** jurors call the SDK encrypt → `vote`; anyone can fetch the three handles
  after close and call `publicDecrypt`; the returned cleartexts + proof go straight to
  `finalize`.

### Privacy caveats (say these out loud)

- **Who voted and when is public**, as is `voteCount` and the existence of a vote.
- **A 3-member committee leaks individual votes from the tally.** E.g. tallies `[2, 1, 0]`
  with three voters tells you exactly who voted for what. Ballot privacy is only meaningful
  with a larger jury / community pool (or if only the aggregate outcome matters).
- **Encrypted votes still cost fees** and depend on async off-chain compute in production.
- **Malformed choices** (anything except 0/1/2) are silently treated as abstentions and do
  not count toward quorum. This is safe (no tally corruption) but means a juror can waste
  their ballot; add client-side validation too.
- **zkFHE / vFHE (HasteBoots)** is not part of this POC: it is research-stage and not in the
  FHETransform SDK. The on-chain guarantees here come from deterministic Solidity rules,
  ACLs and verified decryption proofs.

## 8. Test coverage (16 passing)

- `createDispute`: whitelist, quorum/deadline validation, admin-only, encrypted zero tallies
  with "use" but not "decrypt" rights.
- `vote`: encrypted payload does not expose the choice in calldata/ciphertext; tally handles
  are replaced; whitelist, double-vote and deadline rules; no ACL inheritance to new handles;
  sender binding, tamper rejection, single-use input; malformed choices as abstentions.
- ACL/decryption: no user/public decryption before close; nobody can self-grant ACL; early
  close admin-only; close makes exactly the aggregate tallies public and keeps handle
  identity; second close and premature finalize rejected.
- `finalize`: strict-plurality outcomes (release, refund), tie → Split, forged signer,
  tampered cleartexts, cross-dispute proof reuse, replay protection, quorum enforcement,
  admin early close.

## 9. Known limitations / next steps

- This mock backend must be replaced with the real Primus packages + a BNB Testnet 97 (or
  local Primus stack) deployment before any security claim.
- `Transient` permissions in the mock do not auto-expire at transaction end (the app never
  relies on cross-transaction transient grants; production Primus uses transient storage).
- The reference `primus/ConfidentialVoting.primus.sol` is intentionally not compiled here —
  it targets the new package that is not publicly installable yet. Double-check `chargeFee`,
  `PrimusConfig`, and the multi-handle `cleartexts` layout against the version Primus gives
  you.
- Possible product extensions (not implemented): encrypted delegation / abstain option,
  juror replacement, dispute cancellation, settlement callback restricted to a Synq
  executor, and the Confidential Reputation / zkFHE roadmap items.
