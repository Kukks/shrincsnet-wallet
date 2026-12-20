# Canopy v4–v7 policy wallet recovery

Back up the 12 English BIP39 recovery words and the recovery profile **Canopy v4**. Canopy uses an empty BIP39 passphrase. A password set in Canopy protects the local browser vault and plays no role in key derivation.

Canopy v4 is the default for new test wallets and opens the policy registry, which supports the v4–v7 policies below. All four policies share the same wallet ID and recovery words, but each policy has its own domain-separated receive and change branches. A policy preference decides which policy creates the next receive address and change output. Existing coins keep the policy that created them, and one payment may spend coins from multiple policies.

The same words can also open separate [Canopy v1](recovery-v1.md), [Canopy v2](recovery-v2.md), and [Canopy v3](recovery-v3.md) wallets. In Settings, **Open policy wallet (v4)**, **Open legacy v3 wallet**, **Open legacy v2 wallet**, and **Open legacy v1 wallet** switch between recovery profiles. Existing outputs stay at their original addresses.

Hashstone is an experimental draft and the managed P-521 implementation is not constant-time. Every policy contains SHRINCS in every leaf, and every leaf that uses SHRINCS also requires an ECC signature. No registry policy offers an ECC-only or standalone P-521 leaf. Broadcasting a P-521 path requires a node that supports Hashstone. The deployed SHRINCSnet signet uses an earlier P-521 proposal at leaf version `0xc4` (x-only keys and tagged SHA-512), which is distinct from Hashstone's packed66 keys and SHAKE256 inside `0xc0` `OP_CHECKSIG*`. Confirm node support before broadcasting.

## Policies and address keys

| Policy | Leaves | Purpose |
| --- | --- | --- |
| Canopy v4 · Everyday | `Schnorr \| (P-521 + SHRINCS)` | Cheap Schnorr spends with a P-521 + SHRINCS fallback |
| Canopy v5 · No-secp high assurance | `P-521 + SHRINCS` | Every spend requires P-521 and SHRINCS |
| Canopy v6 · Dual-hybrid vault | `(Schnorr + SHRINCS) \| (P-521 + SHRINCS)` | Every spend requires SHRINCS plus one ECC signature |
| Canopy v7 · No-NIST high assurance | `Schnorr + SHRINCS` | Every spend requires Schnorr and SHRINCS, with no P-521 path |

For policy purpose `1852'` (v4), `1853'` (v5), `1854'` (v6), or `1855'` (v7):

| Key | Path |
| --- | --- |
| A, Schnorr | `m/1212433201'/1'/0'/purpose'/branch/index` |
| K, P-521 | `m/1212433201'/1'/4'/purpose'/branch/index` |
| P, SHRINCS | `m/360'/1'/purpose'/branch'/index'` |

Use branch `0` for receive and `1` for change. Index starts at `0` and is below `2^31`.

- A uses BIP32 from the BIP39 seed.
- K uses the BIP39 seed directly with [libp521/v4](https://github.com/rbitcoin-org/bips/blob/e763b36efe1c661eb56c678a6bf3048065a2375f/bip-p521-schnorr.md): SHAKE256 length-framed expansion, 64-byte chain codes, hardened account steps `1212433201'/1'/4'/purpose'`, normal branch and address children, and packed66 public keys.
- P uses the hardened-only SHRINCS hierarchy and key generation from [Canopy v2](recovery-v2.md#address-keys), with the policy purpose replacing `1850'`.

The path coordinates are experimental Canopy conventions. The wallet ID is the first 16 bytes of SHA-256 of the v4 account A's 74-byte extended public key payload, excluding the version prefix and Base58Check checksum, rendered as lowercase hex. Policies share that wallet ID while using different purpose paths, so rotation never creates a different wallet identity or reuses key material across policies.

## P2MR outputs and spending modes

All leaves have version `0xc0`. A is a 32-byte x-only Schnorr public key, K is a 66-byte packed66 P-521 public key, and P is a 48-byte SHRINCS public key.

| Leaf | Script bytes | Witness stack in serialization order |
| --- | --- | --- |
| Schnorr | `0x20 \|\| A \|\| 0xac` | `[signature A (64 B), script (34 B), control block]` |
| P-521 + SHRINCS | `0x42 \|\| K \|\| 0xad \|\| 0x30 \|\| P \|\| 0xd2` | `[signature P (5,777 B), signature K (132 B), script (118 B), control block]` |
| Schnorr + SHRINCS | `0x20 \|\| A \|\| 0xad \|\| 0x30 \|\| P \|\| 0xd2` | `[signature P (5,777 B), signature A (64 B), script (84 B), control block]` |

Hash each leaf as `TapLeaf(0xc0 || CompactSize(script length) || script)`. A one-leaf policy uses the leaf hash as the P2MR root and a one-byte control block `0xc1`. A two-leaf policy sorts the leaf hashes and commits to them with `TapBranch`; each control block is `0xc1 || siblingLeafHash`. The output is `0x5220 || root`, encoded as a `tb1z…` Bech32m address. P2MR spends reveal a script and its proof, and P2MR has no key-path spend.

Each spend mode selects a path for each input from the policy that created that input:

| Spend mode | Eligible policies | Path |
| --- | --- | --- |
| `hybrid` | v4–v7 | Preferred hybrid leaf per input: P-521 + SHRINCS for v4–v6, Schnorr + SHRINCS for v7 |
| `schnorr` | v4 | Schnorr only |
| `p521-shrincs` | v4–v6 | P-521 + SHRINCS |
| `schnorr-shrincs` | v6–v7 | Schnorr + SHRINCS |

There is no standalone SHRINCS mode in the registry policies. The wallet rejects a mode unsupported by any selected coin instead of silently dropping that coin. `OP_CHECKSIGVERIFY` checks the ECC signature before `OP_CHECKSHRINCS` checks the SHRINCS signature. All paths use the default sighash. P-521 uses key version `0x04` with the `libp521/v4` SHAKE256 transcript; SHRINCS uses key version `3` with context `bitcoin/tapscript` in stateless mode, so recovery and spending need no signing counter. [Pinned P2MR draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-0360.mediawiki) · [Pinned CHECKSHRINCS draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-checkshrincs.md) · [Pinned Hashstone P-521 draft](https://github.com/rbitcoin-org/bips/blob/e763b36efe1c661eb56c678a6bf3048065a2375f/bip-p521-tapscript.md)

## Rotation, watch-only export, and recovery

The **Policy** control changes the active preference for the next receive address and the next change output. It does not rewrite existing coins. A quote records every input's policy and spend mode, and routes change to the active policy's next change address. The user can rotate back and forth without rebuilding the wallet.

Each policy maintains its own receive and change issuance cursor so changing policy does not collide with an address already issued on another branch. These cursors and the active-policy preference are local scan and UX hints. Canopy refuses policy rotation when it cannot persist the policy-use hint, so it cannot issue an address under an unrecorded policy. If the hints are later cleared or damaged, restoring the same words with the v4 profile scans all four policy branches and checks history to choose the next unused receive address. If browser data is lost and an address was issued and used beyond the recovery gap, a wider scan may still be needed, as with any HD wallet. [Recovery limits](recovery-v1.md#recover-or-watch)

Canopy scans both receive and change branches on SHRINCSnet with a gap of 20 unused addresses per policy branch and includes locally saved issuance positions, up to 500 positions per branch. Watch-only export contains one checksummed fixed `mr(...)` descriptor per watched address and policy, in receive-then-change order. Use a descriptor parser that supports raw scripts inside the tree and packed66 P-521 keys. These descriptors can link addresses from the same wallet.

The signer authenticates address batches independently of the browser cache. Batch contents depend on the policy: v4–v6 carry a 48-byte SHRINCS public key and a 66-byte P-521 public key; v7 carries only the SHRINCS key. Each batch ends with a 32-byte HMAC-SHA256 tag over the branch, start, count, and public-key entries using `HMAC-SHA256(bip39Seed, "<policy cache label>")`. The labels are `Canopy v4 Hashstone address cache v1`, `Canopy v5 No-secp address cache v1`, `Canopy v6 dual-hybrid address cache v1`, and `Canopy v7 No-NIST address cache v1`. Browser storage encrypts each policy's batches separately with a profile-specific HKDF salt and scopes them to the vault, policy, and wallet ID.

Parallel Web Workers share derivation of the SHRINCS and P-521 public keys for v4–v7, just as they do for v2 and v3. Each worker receives the policy alongside its address batch and returns only authenticated public-key material for that policy.

[Public v4 recovery vectors](../tests/Signer/recovery-v4.json) cover receive indices 0, 10 and 11 and change indices 0 and 1. Never fund these public fixture addresses. [Signer tests](../tests/Signer/README.md) generate registry transactions for v5–v7 and a mixed-policy spend; the Python verifier independently rederives every policy address and checks each witness.
