# Canopy v2 recovery profile

Back up the 12 English BIP39 recovery words and the profile name **Canopy v2**. This profile uses an empty BIP39 passphrase. A password set in Canopy protects the local browser vault and plays no role in key derivation.

Choose **Canopy v2** when restoring these addresses. The same words can also open a separate [Canopy v1 wallet](recovery-v1.md) with its own addresses and balance. Select v1 to recover outputs created using the original wallet. In Settings, **Open per-address wallet** and **Open original wallet** switch between the profiles. Changing profiles leaves the existing outputs at their original addresses.

## Address keys

| Key | Path |
| --- | --- |
| Schnorr | `m/1212433201'/1'/0'/1850'/branch/index` |
| SHRINCS | `m/360'/1'/1850'/branch'/index'` |

Use branch `0` for receive and `1` for change. Index starts at `0` and is below `2^31`. The Schnorr tree uses BIP32. Its purpose and profile components are Canopy conventions. The account `1850'` identifies the SHRINCSnet experiment. The SHRINCS tree uses the provisional purpose `360'` and hardened-only derivation from the same BIP39 seed. Its paths and HMAC labels follow the [experimental SHRINCS derivation draft](https://github.com/joseairosa/bitcoin-p2mr-pq/blob/96ac68d2fdfbed883c3ba5a039856b39237245b9/doc/p2mr-wallet/shrincs-derivation.md).

1. Split `HMAC-SHA512("Bitcoin SHRINCS seed", bip39Seed)` into a 32-byte secret `k` followed by a 32-byte chain code `c`.
2. For each of the five path steps, split `HMAC-SHA512(c, 0x00 || k || uint32_be(step | 0x80000000))` into the next `k` and `c`. Both HMAC labels use ASCII.
3. Use the first 48 bytes of `HMAC-SHA512("Bitcoin SHRINCS keygen", k)` as the key generation seed. Generate an unbalanced, depth-31 key under the [SHRINCS v0.2.0 draft](https://github.com/SHRINCS/shrincs-bip/blob/9a04e765197b8699ba694a9e4be7e29d257aae34/SHRINCS.md).

Canopy's wallet ID is the first 16 bytes of SHA-256 of the Schnorr account extended public key's 74-byte BIP32 payload, excluding the version prefix and Base58Check checksum, rendered as lowercase hex. The separate v2 account path makes this ID distinct from that of v1 for the same mnemonic.

## P2MR output

| Leaf | Script bytes |
| --- | --- |
| Schnorr | `0x20 || xOnlySchnorrPublicKey || 0xac` |
| SHRINCS | `0x30 || shrincsPublicKey || 0xd2` |

Each address index has a different SHRINCS verification key, so its 50-byte leaf needs no address tag. Canopy v1 added a 32-byte tag and `OP_DROP` because addresses on a branch otherwise shared the same SHRINCS leaf hash. An ordinary Schnorr spend exposes the sibling hash in its control block. Under v2 this hash differs per address because the SHRINCS key differs.

Hash each leaf as `TapLeaf(0xc0 || CompactSize(script length) || script)`. Sort the two hashes lexicographically and commit to their concatenation with `TapBranch`. Both use Bitcoin's tagged SHA-256 construction. The output script is `0x5220 || root`, encoded as a `tb1z…` Bech32m address. A spend reveals `[signature, script, 0xc1 || siblingLeafHash]`. P2MR has no key-path spend. [Pinned P2MR draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-0360.mediawiki)

Either leaf can authorize a spend. SHRINCS signatures use key version `3`, context `bitcoin/tapscript` and stateless mode. Schnorr uses key version `0`. Both use the default sighash. Stateless SHRINCS needs no restored signing counter. If an attacker recovers a Schnorr private key from its public key and has the Merkle proof, they can spend via the Schnorr leaf. [Pinned CHECKSHRINCS draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-checkshrincs.md)

## Watch-only export and recovery scan

The hardened SHRINCS hierarchy cannot derive additional public keys from a public export. A v2 export contains checksummed fixed `mr({pk(...),shrincs(...)})` descriptors in receive-then-change order, each branch starting at index 0. Generate a new export to extend the watched range. The export can link wallet addresses to one another.

Restore on SHRINCSnet. Canopy checks the same [network checkpoint and recovery scan limits as v1](recovery-v1.md#recover-or-watch). It scans a gap of 20 unused addresses on each branch and scans through the saved issuance positions in the local browser, up to 500 positions per branch. An address beyond the recovery gap may need a wider scan if the browser data was lost. Deriving v2 addresses also performs SHRINCS key generation for each index, so a first scan takes longer than one using the shared v1 branch keys.

The browser can reuse an encrypted cache of v2 public keys. The signer authenticates each batch against the wallet seed, branch and index range before use. Clearing this cache causes the keys to be derived again.

[Public v2 recovery vectors](../tests/Signer/recovery-v2.json) cover receive indices 0, 10 and 11 and change indices 0 and 1. Never fund these public fixture addresses. [Signer tests](../tests/Signer/README.md)
