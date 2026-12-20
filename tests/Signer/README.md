# Signer tests

## Native and independent validation

From the wallet repository root with .NET 10 and the pinned NBitcoin dependency provisioned, generate synthetic signed transactions from the public 12-word BIP39 fixture.

```sh
dotnet run -c Release --project tests/Signer -- /tmp/shrincsnet-signer-vectors.json
```

This checks the recovery vectors for [Canopy v1](recovery-v1.json), [Canopy v2](recovery-v2.json), [Canopy v3](recovery-v3.json), and [Canopy v4](recovery-v4.json), along with watch-only reconstruction, PSBT imports, exact fees, coin selection, and rejection of changed funding transactions, amounts, keys and duplicate outpoints. It also exercises the v4–v7 policy registry: single-leaf and dual-hybrid trees, per-policy address cache authentication, explicit spend modes, mixed-policy spending, and change routing after rotation. The v3 and v4 tests cover the ordinary Schnorr and hybrid paths. The v3 hybrid witness contains the SHRINCS signature, the second Schnorr signature, the 84-byte script, and the 33-byte control block, in that order. The v4 hybrid witness contains the SHRINCS signature (5,777 bytes), the packed66 P-521 signature (132 bytes), the 118-byte Hashstone script, and the 33-byte control block. Both profiles' tests remove, corrupt, and swap the signatures and confirm the interpreter and PSBT import reject each case.

Use Python 3.14 and the pinned [SHRINCSnet node](https://github.com/shrincsnet/bitcoin-dev/tree/52785a92f5cbfa7af4be66354b151d7717b0b38f) to independently rederive the addresses, verify signatures and proofs, and check that changing another input's amount or the recipient amount invalidates each signature.

```sh
git init /tmp/shrincsnet-node
git -C /tmp/shrincsnet-node fetch --depth 1 https://github.com/shrincsnet/bitcoin-dev.git 52785a92f5cbfa7af4be66354b151d7717b0b38f
git -C /tmp/shrincsnet-node checkout --detach FETCH_HEAD
python3 -B tests/Signer/verify.py /tmp/shrincsnet-node /tmp/shrincsnet-signer-vectors.json
```

The Python verifier independently rederives all keys and verifies every v1–v4 transaction plus the v4–v7 registry mixed, v5 and v7 transactions, including P-521 and Schnorr + SHRINCS signatures. The pinned SHRINCSnet node predates Hashstone P-521, so the optional C++ interpreter check is skipped for P-521 paths and covers the six v1–v3 transactions. Pass `--recovery-v2`, `--recovery-v3`, or `--recovery-v4` in place of the signer fixture filename to print that profile's independently derived recovery vectors.

To also run the C++ interpreter from the same commit, use Linux with CMake, Ninja, a C++23 compiler and the node's build dependencies installed.

```sh
cmake -S /tmp/shrincsnet-node -B /tmp/shrincsnet-node-build -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_TESTS=OFF -DBUILD_BITCOIN_BIN=OFF -DBUILD_DAEMON=OFF \
  -DBUILD_CLI=OFF -DENABLE_WALLET=OFF -DENABLE_IPC=OFF -DWITH_EMBEDDED_ASMAP=OFF
cmake --build /tmp/shrincsnet-node-build --parallel 5 --target bitcoin_consensus bitcoin_crypto secp256k1
g++ -std=c++23 -O2 -I/tmp/shrincsnet-node/src -I/tmp/shrincsnet-node-build/src \
  tests/Signer/verify.cpp -L/tmp/shrincsnet-node-build/lib \
  -L/tmp/shrincsnet-node-build/src/secp256k1/lib -lbitcoin_consensus -lbitcoin_crypto -lsecp256k1 \
  -o /tmp/shrincsnet-verify
python3 -B tests/Signer/verify.py /tmp/shrincsnet-node /tmp/shrincsnet-signer-vectors.json /tmp/shrincsnet-verify
```

The C++ interpreter enables P2MR and both Hashcover flags. For v1–v3 it checks all six three-input transactions and rejects mutations covering prevout amounts, payment amounts, Merkle proofs, and hybrid signatures. The scripts use synthetic funding and run offline after the dependencies are available.
