# Canopy v4 recovery profile

Back up the 12 English BIP39 recovery words and the profile name **Canopy v4**. Choose **Canopy v4 · Hashstone P-521 + SHRINCS** when restoring. Canopy uses an empty BIP39 passphrase. A password set in Canopy protects the local browser vault and plays no role in key derivation.

Canopy v4 is the default for new test wallets. It uses [Hashstone](https://hashstone.org/) to pair an ordinary Schnorr leaf with a hybrid leaf that requires both a P-521 signature and a SHRINCS signature. The same words can also open separate [Canopy v1](recovery-v1.md), [Canopy v2](recovery-v2.md), and [Canopy v3](recovery-v3.md) wallets. In Settings, **Open Hashstone wallet**, **Open hybrid wallet**, **Open per-address wallet**, and **Open original wallet** switch between profiles. Existing outputs stay at their original addresses.

Hashstone is an experimental draft and this managed P-521 implementation is not constant-time. The Schnorr-only leaf uses the existing P2MR rules. Broadcasting the hybrid P-521 + SHRINCS path requires a node that supports Hashstone. The deployed SHRINCSnet signet uses an earlier P-521 proposal at leaf version `0xc4` (x-only keys and tagged SHA-512), which is distinct from Hashstone's packed66 keys and SHAKE256 inside `0xc0` `OP_CHECKSIG*`. Confirm node support before broadcasting a hybrid v4 spend.

## Address keys

| Key | Path |
| --- | --- |
| A, ordinary Schnorr | `m/1212433201'/1'/0'/1852'/branch/index` |
| K, hybrid P-521 | `m/1212433201'/1'/4'/1852'/branch/index` |
| P, hybrid SHRINCS | `m/360'/1'/1852'/branch'/index'` |

Use branch `0` for receive and `1` for change. Index starts at `0` and is below `2^31`.

- A uses BIP32 from the BIP39 seed.
- K uses the BIP39 seed directly with [libp521/v4](https://github.com/rbitcoin-org/bips/blob/e763b36efe1c661eb56c678a6bf3048065a2375f/bip-p521-schnorr.md): SHAKE256 length-framed expansion, 64-byte chain codes, hardened account steps `1212433201'/1'/4'/1852'`, normal branch and address children, and packed66 public keys.
- P uses the hardened-only SHRINCS hierarchy and key generation from [Canopy v2](recovery-v2.md#address-keys), with `1852'` replacing `1850'` in the path.

The path coordinates are experimental Canopy conventions. The wallet ID is the first 16 bytes of SHA-256 of account A's 74-byte extended public key payload, excluding the version prefix and Base58Check checksum, rendered as lowercase hex. The v4 account path gives this profile a distinct wallet ID.

## P2MR output

Both leaves have version `0xc0`. A is a 32-byte x-only Schnorr public key, K is a 66-byte packed66 P-521 public key, and P is a 48-byte SHRINCS public key.

| Spending path | Script bytes | Witness stack in serialization order |
| --- | --- | --- |
| Schnorr only | `0x20 \|\| A \|\| 0xac` | `[signature A (64 B), script (34 B), control block (33 B)]` |
| P-521 + SHRINCS | `0x42 \|\| K \|\| 0xad \|\| 0x30 \|\| P \|\| 0xd2` | `[signature P (5,777 B), signature K (132 B), script (118 B), control block (33 B)]` |

The hybrid leaf is `OP_PUSHBYTES_66 K OP_CHECKSIGVERIFY OP_PUSHBYTES_48 P OP_CHECKSHRINCS` and is 118 bytes. `OP_CHECKSIGVERIFY` checks the P-521 signature before `OP_CHECKSHRINCS` checks the SHRINCS signature. Both use the default sighash. The P-521 signature is 132 bytes (packed66 `R` followed by a 66-byte big-endian scalar `s`) and signs the BIP 342 message with key version `0x04` and the `libp521/v4` SHAKE256 transcript. SHRINCS uses key version `3` with context `bitcoin/tapscript` in stateless mode, so recovery needs no signing counter.

Hash each leaf as `TapLeaf(0xc0 || CompactSize(script length) || script)`. Sort the two hashes lexicographically and commit to the pair with `TapBranch`. The output is `0x5220 || root`, encoded as a `tb1z…` Bech32m address. Each control block is `0xc1 || siblingLeafHash`. P2MR spends reveal a script and its proof, and P2MR has no key-path spend. The ordinary leaf can authorize a spend with signature A alone. The same browser wallet derives all three keys from one recovery phrase. [Pinned P2MR draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-0360.mediawiki) · [Pinned CHECKSHRINCS draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-checkshrincs.md) · [Pinned Hashstone P-521 draft](https://github.com/rbitcoin-org/bips/blob/e763b36efe1c661eb56c678a6bf3048065a2375f/bip-p521-tapscript.md)

## Watch-only export and recovery scan

Canopy exports checksummed fixed `mr({pk(A),raw(hybrid_script)})` descriptors in receive-then-change order, each branch starting at index 0. Use a Hashcover descriptor parser that supports a raw script inside the tree and a 66-byte packed66 P-521 key. Export again to extend the watched range. These descriptors can link addresses from the same wallet.

Canopy scans both branches on SHRINCSnet with a gap of 20 unused addresses and includes locally saved issuance positions, up to 500 positions on each branch. If you lose the browser data and have issued past the recovery gap, you may need a wider scan. Restored wallets check history to choose the next unused receive address. [Recovery limits](recovery-v1.md#recover-or-watch)

The signer authenticates address batches independently of the browser cache. A v4 batch contains 114 bytes per address: the 48-byte SHRINCS public key followed by the 66-byte packed66 P-521 public key, followed by a 32-byte HMAC-SHA256 tag. Its MAC covers the branch, start and count as 32-bit big-endian integers followed by the public-key entries. The MAC key is `HMAC-SHA256(bip39Seed, "Canopy v4 Hashstone address cache v1")`. Browser storage encrypts the batches with the profile-specific HKDF salt `Canopy v4 address cache` and scopes them to the vault, profile and wallet ID. Clearing the cache causes the keys to be derived again.

Parallel Web Workers share derivation of the SHRINCS and P-521 public keys for v4, just as they do for v2 and v3.

[Public v4 recovery vectors](../tests/Signer/recovery-v4.json) cover receive indices 0, 10 and 11 and change indices 0 and 1. Never fund these public fixture addresses. [Signer tests](../tests/Signer/README.md)
