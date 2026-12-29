# Recover a Canopy Hashstone wallet

Use the 12 English BIP 39 words from this test wallet. Canopy uses an empty BIP 39 passphrase. The optional browser password unlocks a local record and has no role in address derivation. Never enter mainnet words.

The [restarted SHRINCSnet](https://shrincsnet.com/) has network magic `792cf696`. Signet genesis is shared. The distinguishing block at height 1 is `000001b79fd622b52cdda534e19b38d95414b0aa1ed7fa408e02c6ea7606c6bb`. The browser stores this network's records under the `canopy/792cf696/` local storage prefix and `canopy-792cf696` IndexedDB database. It leaves earlier records alone, including during removal. Entering old test words derives the current tree. The retired chain's addresses, coins and history are outside this wallet.

## Derive six keys per address

Use the BIP 39 seed. Let `b` be 0 for receive or 1 for change, and `i` the zero-based address index. Both are below 2³¹. An apostrophe marks a hardened child. Use `p = 1858` for the three single-key leaves and `p = 1859` for the combined leaf. These are Canopy-specific derivation choices.

| Key | Path | Public key |
| --- | --- | --- |
| S | `m/1212433201'/1'/0'/p'/b/i` | 32-byte x-only secp256k1, BIP 32 |
| P | `m/1212433201'/1'/4'/p'/b/i` | 66-byte packed point, libp521/v4 HD |
| Q | `m/360'/1'/p'/b'/i'` | 48-byte SHRINCS public key |

For Q, start with HMAC-SHA512 of the seed under the ASCII key `Bitcoin SHRINCS seed`. At each step split the result into 32-byte secret and chain code halves. HMAC the concatenation of a zero byte, the secret and the hardened child number in four-byte big-endian order under the chain code. After the last step, HMAC the final secret under `Bitcoin SHRINCS keygen` and take the first 48 bytes as the SHRINCS keygen seed. Use an unbalanced tree of depth 31, encoded as `001f`. The [Python verifier](../tests/Signer/verify.py) independently implements these paths.

The local wallet identifier is the first 16 bytes of SHA-256 of NBitcoin's serialized neutered S account at `m/1212433201'/1'/0'/1858'`, in lowercase hex. This identifier is only for local bookkeeping.

## Reconstruct the tree

Use leaf version `0xc2` and direct pushes. The following table spells out the scripts as hex opcodes with public keys in angle brackets. The suffix indicates the value of `p`.

| Leaf | Script |
| --- | --- |
| A | `20 <S1858> ac` |
| B | `42 <P1858> ac` |
| C | `30 <Q1858> ac` |
| D | `20 <S1859> ad 42 <P1859> ad 30 <Q1859> ac` |

Compute BIP 341 TapLeaf hashes of the leaf version, CompactSize length and script bytes. Pair A with B and C with D. At each level sort the two hashes lexicographically and apply TapBranch to their concatenation. Encode the final 32-byte root as a witness version 2 Bech32m address with HRP `tb`. Its scriptPubKey is `52 20 <root>`. A control block starts with `c3`, followed by the sibling leaf hash and then the sibling branch hash. The witness for D stacks the SHRINCS, P-521 and Schnorr signatures in that order, then the script and control block. Canopy signs with the default sighash.

Each watch descriptor describes a single output using checksummed `mr({{hidden(A),hidden(B)},{hidden(C),hidden(D)}})` with the actual leaf hashes. It omits the public keys and cannot derive more addresses or recover the signing keys.

## Discover funds

Scan both branches from index 0. Continue until 20 consecutive addresses after the last used address have no history. Include spent addresses in history. This browser scans at most 500 entries per branch and stops issuing addresses beyond index 479 to preserve room for discovery. Local issuance cursors can extend the scan within that range. They are hints and are absent after restoring on a different device.

The [public recovery vectors](../tests/Signer/recovery.json) cover indices 0 and 1 on each branch. The first receive address for the public test phrase is `tb1zr47mptp572meu9vqwrhflj47svq8q49pkrnuc6qmfyhcyj2hdzuqrdyr2j`. Anyone can spend outputs sent there.

## Recover signing ability

The words recover stateless signing for every path. They do not recover one-time leaf reservations. Keep stateful signing disabled unless the original protected signer can establish its continuous state for that exact public key. An absent entry after restore is never permission to start at zero. A transaction history, a wallet cache and an exported PSBT cannot prove that a signature was never issued. The [local TPM signer](../Wallet.Signer/README.md) only enrolls newly generated words. For an existing wallet it requires the original TPM, current state file, NV authorization and words. If any of these are lost, restore the words in Canopy and leave compact signing off.
