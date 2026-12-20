# Canopy v3 recovery profile

Back up the 12 English BIP39 recovery words and the profile name **Canopy v3**. Choose **Canopy v3 · Schnorr + SHRINCS** when restoring. Canopy uses an empty BIP39 passphrase. A password set in Canopy protects the local browser vault and plays no role in key derivation.

Canopy v4 is the default for new wallets and opens the v4–v7 policy registry, including a Hashstone P-521 hybrid path. The same words can open separate recovery profiles. Choose [Canopy v1](recovery-v1.md) for original wallets, [Canopy v2](recovery-v2.md) for the per-address wallet with an independent SHRINCS spend path, or [Canopy v4–v7](recovery-v4.md) for the policy wallet. In Settings, **Open policy wallet (v4)**, **Open legacy v3 wallet**, **Open legacy v2 wallet**, and **Open legacy v1 wallet** open the corresponding profile. Existing outputs stay at their original addresses.

## Address keys

| Key | Path |
| --- | --- |
| A, ordinary Schnorr | `m/1212433201'/1'/0'/1851'/branch/index` |
| B, hybrid Schnorr | `m/1212433201'/1'/1'/1851'/branch/index` |
| P, hybrid SHRINCS | `m/360'/1'/1851'/branch'/index'` |

Use branch `0` for receive and `1` for change. Index starts at `0` and is below `2^31`. A and B use BIP32. P uses the same hardened hierarchy and key generation as v2, with `1851'` replacing `1850'` in the path. The path coordinates are experimental Canopy conventions. The network checkpoint remains at height 1850. [BIP32](https://github.com/bitcoin/bips/blob/master/bip-0032.mediawiki) · [SHRINCS derivation](recovery-v2.md#address-keys)

The wallet ID is the first 16 bytes of SHA-256 of account A's 74-byte extended public key payload, excluding the version prefix and Base58Check checksum, rendered as lowercase hex. Account A's v3 path gives this profile a distinct wallet ID.

## P2MR output

Both leaves have version `0xc0`. A and B below are 32-byte x-only public keys. P is a 48-byte SHRINCS public key.

| Spending path | Script bytes | Witness stack in serialization order |
| --- | --- | --- |
| Schnorr only | `0x20 \|\| A \|\| 0xac` | `[signature A (64 B), script (34 B), control block (33 B)]` |
| Schnorr + SHRINCS | `0x20 \|\| B \|\| 0xad \|\| 0x30 \|\| P \|\| 0xd2` | `[signature P (5,777 B), signature B (64 B), script (84 B), control block (33 B)]` |

Hash each leaf as `TapLeaf(0xc0 || CompactSize(script length) || script)`. Sort the two hashes lexicographically and commit to the pair with `TapBranch`. The output is `0x5220 || root`, encoded as a `tb1z…` Bech32m address. Each control block is `0xc1 || siblingLeafHash`. P2MR spends reveal a script and its proof. [Pinned P2MR draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-0360.mediawiki)

On the hybrid path, `OP_CHECKSIGVERIFY` checks signature B before `OP_CHECKSHRINCS` checks signature P. Canopy uses the default sighash, key version `0` for Schnorr and key version `3` with context `bitcoin/tapscript` for stateless SHRINCS. The ordinary leaf can authorize a spend with signature A alone. The same browser wallet derives all three keys from one recovery phrase. [Pinned CHECKSHRINCS draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-checkshrincs.md)

## Watch-only export and recovery scan

Canopy exports checksummed fixed `mr({pk(A),raw(hybrid_script)})` descriptors in receive-then-change order, each branch starting at index 0. Use a Hashcover descriptor parser that supports a raw script inside the tree. Export again to extend the watched range. These descriptors can link addresses from the same wallet.

Canopy scans both branches on SHRINCSnet with a gap of 20 unused addresses and includes locally saved issuance positions, up to 500 positions on each branch. If you lose the browser data and have issued past the recovery gap, you may need a wider scan. Restored wallets check history to choose the next unused receive address. [Recovery limits](recovery-v1.md#recover-or-watch)

The signer authenticates address batches independently of the browser cache. A v3 batch contains 48 bytes per SHRINCS public key and a 32-byte HMAC-SHA256 tag. Its MAC covers the branch, start and count as 32-bit big-endian integers followed by the public keys. The MAC key is `HMAC-SHA256(bip39Seed, "Canopy v3 SHRINCS address cache v1")`. Browser storage encrypts the batches and scopes them to the vault, profile and wallet ID. Clearing the cache causes the keys to be derived again.

[Public v3 recovery vectors](../tests/Signer/recovery-v3.json) cover receive indices 0, 10 and 11 and change indices 0 and 1. Never fund these public fixture addresses. [Signer tests](../tests/Signer/README.md)
