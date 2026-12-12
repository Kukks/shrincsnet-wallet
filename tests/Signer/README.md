# Signer tests

## Native and independent validation

From the wallet repository root with .NET 10 and the pinned NBitcoin dependency provisioned, generate synthetic signed transactions from the public 12-word BIP39 fixture.

```sh
dotnet run -c Release --project tests/Signer -- /tmp/shrincsnet-signer-vectors.json
```

This checks the recovery vectors for [Canopy v1](recovery-v1.json), [Canopy v2](recovery-v2.json), and [Canopy v3](recovery-v3.json), along with watch-only reconstruction, PSBT imports, exact fees, coin selection, and rejection of changed funding transactions, amounts, keys and duplicate outpoints. The v3 tests cover the ordinary Schnorr and hybrid paths. The hybrid witness contains the SHRINCS signature, the second Schnorr signature, the 84-byte script, and the 33-byte control block, in that order. The tests remove, corrupt, and swap the signatures and confirm the interpreter and PSBT import reject each case.

Use Python 3.14 and the pinned [SHRINCSnet node](https://github.com/shrincsnet/bitcoin-dev/tree/52785a92f5cbfa7af4be66354b151d7717b0b38f) to independently rederive the addresses, verify signatures and proofs, and check that changing another input's amount or the recipient amount invalidates each signature.

```sh
git init /tmp/shrincsnet-node
git -C /tmp/shrincsnet-node fetch --depth 1 https://github.com/shrincsnet/bitcoin-dev.git 52785a92f5cbfa7af4be66354b151d7717b0b38f
git -C /tmp/shrincsnet-node checkout --detach FETCH_HEAD
python3 -B tests/Signer/verify.py /tmp/shrincsnet-node /tmp/shrincsnet-signer-vectors.json
```

Pass `--recovery-v2` or `--recovery-v3` in place of the signer fixture filename to print that profile's independently derived recovery vectors.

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

The interpreter enables P2MR and both Hashcover flags. It checks all six three-input transactions and 69 mutations covering prevout amounts, payment amounts, Merkle proofs, and hybrid signatures. The scripts use synthetic funding and run offline after the dependencies are available.
