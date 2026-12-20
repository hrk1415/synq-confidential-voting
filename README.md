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

## 0. Real Primus integration on BNB Testnet 97 — current status

> **বাংলা:** আসল Primus SDK (`@primuslabs/fhetransform-sdk@0.4.7`) আর BNB Testnet 97-এর আসল
> on-chain system contracts (FHEExecutor / ACL / Decryption) দিয়ে `ConfidentialVotingPrimus`
> **লাইভ 97-এ deploy হয়েছে**: `0x7139b86490ff9288417BBbc3eeE451E25b742445`
> (tx `0xda2892aa…33cf`, block `149547968`)। deployer `0x72e4…2b78`-এ 0.0005 tBNB ফান্ড
> আসার পর deploy, live `createDispute` (dispute 0) আর live `closeVoting` — তিনটাই আসল
> 97 contracts-এর বিরুদ্ধে সফল (নিচে tx সহ)। **কিন্তু আসল end-to-end (`vote` → `publicDecrypt`
> → `finalize`) এখনো হয়নি**, কারণ দুইটা বাহ্যিক blocker: (১) Primus-এর testnet Jazz relayer
> (gateway) এখনো unfunded — `encrypt` ও `publicDecrypt` দুটো endpoint-ই একই ভুল দেয়:
> `insufficient funds for gas * price + value: balance 3050352595965`, তাই Jazz কোনো
> inputProof বা decryption proof দিতে পারছে না; (২) deploy-এর পর deployer wallet-এ মাত্র
> `0.000245 tBNB` আছে — ৩ জন juror fund + vote fees-এর জন্য আরও ~`0.004 tBNB` লাগবে।
> Nice-to-know: নতুন `@primuslabs/fhe-contracts` npm-এ publish নেই, তাই `nc97-fhe-contracts@0.1.0`
> alias করে আর 97-এ deployed real ABI-র সাথে মিলিয়ে `PrimusConfig97.sol` লেখা হয়েছে।

### What is implemented (real, not mock)

| File | Purpose |
|---|---|
| `contracts/primus/PrimusConfig97.sol` | chain-97-only wiring to the real Primus contracts (`ACL 0x73d8…98B5`, `FHEExecutor 0xfA1f…1ceb`, `Decryption 0x979A…b4d7`), `chargeFee`, `_makePubliclyDecryptable` (ACL `allowForDecryption`), `_checkDecryptionProof` (Decryption `verifyPublicDecryptionEIP712KMSSignature`) |
| `contracts/primus/ConfidentialVotingPrimus.sol` | Same dispute logic as the mock POC, compiled against the real `FHE` library: `fromUnverified`, `eq` (scalar), `select`, `add`, `accessPolicy`, public-decryptable tallies, sync KMS proof check in `finalize` |
| `scripts/deploy-bnb97.mjs` | Deploys to chain 97 using `PRIVATE_KEY`/`RPC_URL` from `.env`, writes `deployments/bnb97.json` |
| `scripts/e2e-bnb97.mjs` | Real flow: `createDispute` → SDK `encrypt` ×3 → `vote` ×3 → `closeVoting` → SDK `publicDecrypt` → `finalize`, writes `deployments/bnb97.e2e.json` |
| `scripts/fork-smoke-bnb97.ts` + `hardhat.fork97.config.ts` | Local Hardhat chain forked from **live 97 state**, talks to the real deployed Primus system contracts (no mocks) |

### Verified on a fork of live 97 state (`npm run smoke:fork97`)

Run against block `149533963` with the real deployed FHEExecutor / ACL / Decryption:

- `createDispute` with `msg.value = 0` → reverts with `ZeroAmount()` (`0x1f2a2005`) from the real
  FHEExecutor `chargeFee`. With `msg.value = 0.0001 tBNB` → succeeds (gas `382283`).
- Two real `trivialEncrypt` calls produce equal encrypted-zero handles
  (`0x893cf3ef…100321`); `ACL.isAllowed(handle, voting) == true`,
  `ACL.isAllowedForDecryption(handle) == false`.
- `vote` by a non-juror with `0.000936 tBNB` attached → `NotJuror()` (proves the real
  `chargeFee(msg.sender)` call executes and the guard fires afterwards).
- `closeVoting` → real `ACL.isAllowedForDecryption(handle) == true` for all three tally handles.
- `finalize` with a forged proof → reverts with `DeserializingDecryptionProofFail()`
  (`0x8d9c3069`) from the real Decryption contract.

### Live on BNB Testnet 97 (2026-12-20)

Deployment (`deployments/bnb97.json`, public txs):

| Item | Value |
|---|---|
| `ConfidentialVotingPrimus` | `0x7139b86490ff9288417BBbc3eeE451E25b742445` |
| Admin / deployer | `0x72e4F828bf4b08Fac447568aA1E3166228cC2b78` |
| Deploy tx | `0xda2892aa6ec3c001859138b26582ba71c7e80f61ab5197e80c85fa70f84733cf` (block 149547968, gas 1,957,857) |
| Live `createDispute` tx | `0x22e3b73b322ba939726d500cf42f202eab486e31fee85a6d87732be30b0cbaf8` (block 149548068, disputeId 0, gas 405,976) |
| Live `closeVoting` tx | `0xa9033444150cbf1f45ad809ea0f93254ccf3a6e38a8611b932170bccc4c00629` (gas 82,719) |
| Tally handles (all equal encrypted 0) | `0x893cf3ef4f53832c180fb7d26c98c48fd5b5d1fa0000000008e9ec2408100321` ×3 |

Live checks (real 97 system contracts, raw log in `deployments/bnb97.live-check.json`):

- `voting.admin()`, `ACL_ADDRESS()`, `FHE_EXECUTOR_ADDRESS()`, `DECRYPTION_ADDRESS()` return the
  expected real 97 addresses.
- After `createDispute`: the two `trivialEncrypt` tallies produced equal handles;
  `ACL.isAllowed(handle, voting) == true`; `ACL.isAllowedForDecryption(handle) == false`
  before close.
- After `closeVoting`: `ACL.isAllowedForDecryption(handle) == true` for all three tallies.

This dispute 0 was created and closed without votes (only a live plumbing/ACL check on the
real contracts; it has zero tallies). No real voter `inputProof`/`decryptionProof` could be
obtained yet because of the Jazz relayer issue below.

### Real SDK check (hosted Jazz testnet) — STILL BLOCKED

`@primuslabs/fhetransform-sdk@0.4.7` is installed and its Node/WASM path works up to the
hosted Jazz call: key URL fetch, TFHE ZK encryption locally, then `POST /v2/input-proof`
(202, job queued). The job then fails while Primus' own relayer tries to send the on-chain
proof-registration transaction. Both SDK endpoints fail the same way against the live 97
relayer balance (`3050352595965` wei):

```
[06:58 UTC] input-proof:  Transaction failed ... error code -32000:
            insufficient funds for gas * price + value: balance 3050352595965,
            tx cost 13082200000000, overshot 10031847404035
[07:08 UTC] input-proof:  Transaction failed ... error code -32000:
            transaction gas price below minimum: gas tip cap 1, minimum needed 100000000
[08:51 UTC] input-proof:  Transaction failed ... error code -32000:
            insufficient funds for gas * price + value: balance 3050352595965,
            tx cost 13082200000000, overshot 10031847404035
[08:52 UTC] public-decrypt: Transaction failed ... error code -32000:
            insufficient funds for gas * price + value: balance 3050352595965,
            tx cost 24540450000000, overshot 21490097404035
```

So `encrypt` cannot currently return handles/inputProof, and `publicDecrypt` cannot return
cleartexts/decryptionProof on 97 — this is a Primus testnet infrastructure issue (relayer tx
failing on-chain; no `VerifyProofRequest` logs on `0x2612…C4dec` in the last ~120k blocks, no
ACL/Decryption logs in the last 60k blocks at the time of testing). Mainnet Jazz rejects chain
97 (`Must match Gateway chain ID 56; received 97`), so there is no alternative endpoint.

### Blocker & how to finish

1. **Primus Jazz testnet relayer must be funded / fixed** (contact Primus; its relayer tx
   fails with insufficient funds on chain 97). Without it no real `encrypt`/`publicDecrypt`
   proof on 97.
2. **Fund the deployer** `0x72e4F828bf4b08Fac447568aA1E3166228cC2b78` (throwaway testnet-only
   key in `.env`) with ~`0.004 tBNB` more for the full e2e run (3 jurors × 0.0012 tBNB
   funding + ~0.00001 createDispute + gas buffer; a vote costs ≈ 0.000459 tBNB of FHE fees,
   SDK's conservative estimate is 0.000936 tBNB). Current balance: `0.0002453448 tBNB`
   (after deploy + live createDispute + closeVoting).
3. Then run:
   ```bash
   npm run e2e:bnb97       # real encrypt -> vote x3 -> close -> publicDecrypt -> finalize
   ```
   (`npm run deploy:bnb97` is already done; only needed again for a fresh deployment.)

### On-chain fee notes (BNB Testnet 97, read live from FHEExecutor)

- `getAllOpPrices()`: `fheAdd` 108000 gwei, `fheEq` 9000 gwei, `fheIfThenElse` 36000 gwei,
  `trivialEncrypt` 0, `verifyAttestation` 0 (indices 1, 9, 15, 16, 17).
- `vote` runs `verifyAttestation` + 3×`fheEq` + 3×`fheIfThenElse` + 3×`fheAdd` ≈
  `4.59e14 wei` = **0.000459 tBNB**. `sdk.estimateFheFee(addr, "vote", 97n)` returns a
  conservative `0.000936 tBNB`; overfunding stays as prepaid balance on the FHEExecutor.
- `createDispute` only runs 2×`trivialEncrypt` (price 0), but `chargeFee` reverts on
  `msg.value == 0` (live check reverted with `ZeroAmount()`), so attach a tiny nonzero value
  (scripts use 0.00001–0.0001 tBNB).
- `closeVoting` and `finalize` do no fee-bearing FHE ops, so they are plain (non-payable).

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
│   ├── ConfidentialVoting.sol        # mock POC app logic
│   ├── fhe/                          # mock-side Primus-style library facade
│   ├── mocks/
│   │   └── MockFHEVM.sol             # local mock: ACL + ops + ECDSA "KMS" proof verifier
│   └── primus/
│       ├── PrimusConfig97.sol        # real BNB Testnet 97 wiring (ACL/Executor/Decryption, fees)
│       └── ConfidentialVotingPrimus.sol # real-FHE-library voting contract (compiles)
├── test/
│   ├── helpers.ts                    # mock encryptor, local decrypt, publicDecrypt builder
│   └── ConfidentialVoting.test.ts    # 16 tests
├── scripts/
│   ├── demo.ts                       # runnable mock end-to-end walkthrough
│   ├── deploy-bnb97.mjs              # real 97 deployment (ethers, artifacts)
│   ├── e2e-bnb97.mjs                 # real 97 flow with @primuslabs/fhetransform-sdk
│   └── fork-smoke-bnb97.ts           # real-contract smoke test on a local 97 fork
├── primus/
│   └── ConfidentialVoting.primus.sol # UNCOMPILED reference draft (new docs API)
├── hardhat.config.ts                 # local (31337) + BNB Testnet 97 network
├── hardhat.fork97.config.ts          # fork of live 97 state for smoke tests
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

> Status: steps 1–4 are implemented in `contracts/primus/*`, `scripts/deploy-bnb97.mjs` and
> `scripts/e2e-bnb97.mjs` (see section 0). Step 6–7 remain blocked on the external items in
> section 0.

1. **Get access to current packages.** The docs' package `@primuslabs/fhe-contracts` is not
   on public npm right now (`npm view` → 404); the starter template's alias
   `nc97-fhe-contracts@0.1.0` has the older API (`requestDecryption` callback style and a
   stub `_verifySignatures` that returns `true`). `ConfidentialVotingPrimus` deliberately does
   **not** use those legacy decryption helpers: it calls the live 97 contracts directly for
   `allowForDecryption` and `verifyPublicDecryptionEIP712KMSSignature` via `PrimusConfig97`.
   The FHE ops it uses (`fheAdd`, `fheEq`, `fheIfThenElse`, `trivialEncrypt`,
   `verifyAttestation`, `chargeFee`) were confirmed present in the deployed 97 FHEExecutor
   implementation bytecode and exercised on a 97 fork.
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
