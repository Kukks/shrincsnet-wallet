# Canopy v1 recovery profile

Canopy v1 defines which receive and change addresses a 12-word English [BIP39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki) mnemonic controls on SHRINCSnet. It uses the empty BIP39 passphrase and the resulting 64-byte seed for two separate key trees. A browser-storage password has no effect on derivation. Canopy's numeric coordinates and SHRINCS hierarchy are experimental wallet conventions. [BIP32](https://github.com/bitcoin/bips/blob/master/bip-0032.mediawiki) specifies the Schnorr key hierarchy, while [Hashcover's P2MR](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-0360.mediawiki) and [CHECKSHRINCS](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-checkshrincs.md) drafts specify the output and spend rules.

## Derive both keys

| Key | Path | Scope |
| --- | --- | --- |
| Schnorr | `m/1212433201'/1'/2'/1850'/branch/index` | Unique per address in the BIP32 tree |
| SHRINCS | `m/1212433201'/1'/2'/1850'/branch'/0'` | One key per branch in a separate hash-only tree |

Use branch `0` for receive and `1` for change. Index starts at `0` and is below `2^31`. The first four path components are fixed for v1. They select the experiment purpose, test network, tagged policy, and SHRINCSnet account. The account coordinate `1850'` refers to SHRINCSnet's Hashcover activation height. An apostrophe marks a hardened step. Canopy's wallet ID is the first 16 bytes of SHA-256 of the account extended public key's 74-byte BIP32 payload, excluding the version prefix and Base58Check checksum, rendered as lowercase hex.

For Schnorr, derive the unhardened branch and address children and take the 32-byte x-only public key and 32-byte chain code of the address child. For SHRINCS, derive the key and chain code independently from the BIP39 seed.

1. Split `HMAC-SHA512("Bitcoin SHRINCS seed", seed)` into a 32-byte secret `k` followed by a 32-byte chain code `c`. HMAC inputs here are written as `HMAC(key, message)` and labels contain ASCII bytes.
2. For each of the six path steps, split `HMAC-SHA512(c, 0x00 || k || uint32_be(step | 0x80000000))` into the next `k` and `c`.
3. Use the first 48 bytes of `HMAC-SHA512("Bitcoin SHRINCS keygen", k)` to generate an unbalanced, depth-31 key under the [SHRINCS v0.2.0 draft](https://github.com/SHRINCS/shrincs-bip/blob/9a04e765197b8699ba694a9e4be7e29d257aae34/SHRINCS.md).

## Reconstruct the output

The two leaf scripts below are serialized bytes. `tag` is SHA-256 of the Schnorr address child's chain code.

| Leaf | Script bytes |
| --- | --- |
| Schnorr | `0x20 || xOnlySchnorrPublicKey || 0xac` |
| SHRINCS | `0x20 || tag || 0x75 || 0x30 || shrincsPublicKey || 0xd2` |

Hash each script with `TapLeaf` over `0xc0 || CompactSize(script length) || script`. Sort the two 32-byte hashes lexicographically and commit to their concatenation with `TapBranch`. Both are Bitcoin tagged SHA-256 hashes. The output script is `0x5220 || root`, encoded for users as a `tb1z…` [Bech32m](https://github.com/bitcoin/bips/blob/master/bip-0350.mediawiki) address. A spend reveals `[signature, script, 0xc1 || siblingLeafHash]`. P2MR has no key-path spend.

Either leaf can authorize a spend. The per-address tag prevents distinct outputs on a branch from reusing the same SHRINCS leaf hash, while a SHRINCS spend reveals the shared branch public key. An attacker with the Schnorr private key and its Merkle proof can spend via the Schnorr leaf.

Canopy signs with the default sighash. The Schnorr and SHRINCS leaves use tapscript key versions 0 and 3, respectively. SHRINCS signatures use context `bitcoin/tapscript` and stateless mode, so recovery needs no signing counter.

## Recover or watch

Use the mnemonic with this profile and the SHRINCSnet chain. Canopy pins the Hashcover activation block at height 1850 to `0000017290092a4e4828d1831cbe749c56fb938e8c1fb87e784825f31a91bf3f`. It scans both branches through the latest used address plus 20 unused addresses and checks through this browser's saved issuance positions. The scan covers at most 500 entries per branch. Canopy issues addresses through index 479, leaving room for the lookahead. Restore elsewhere can miss addresses beyond a gap of 20 unused addresses. Chain history cannot rediscover addresses that were issued and never paid.

The watch-only export gives one experimental Hashcover descriptor per branch. Each combines that branch's extended public key with its SHRINCS public key and the tagged leaf rule. Those public inputs suffice to derive both scripts and the address at each index.

[Public recovery vectors](../tests/Signer/recovery-v1.json) cover receive indices 0 and 10 and change index 0. They fix the paths, leaf scripts, roots, and addresses for a public mnemonic. Never fund those addresses. The [native and independent verification commands](../tests/Signer/README.md) check the same vectors.
