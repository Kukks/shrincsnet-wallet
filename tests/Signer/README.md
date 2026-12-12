# Signer tests

## Native and independent validation

From the wallet repository root with .NET 10 and the pinned NBitcoin dependency provisioned, generate synthetic signed transactions from the public 12-word BIP39 fixture.

```sh
dotnet run -c Release --project tests/Signer -- /tmp/shrincsnet-signer-vectors.json
```

This checks the recovery vectors for [Canopy v1](recovery-v1.json) and [Canopy v2](recovery-v2.json), watch-only reconstruction, PSBT imports, fees in both signing modes, send max, and rejection of changed funding transactions, amounts, keys and duplicate outpoints. The v2 transaction spends two receive outputs at different indices and one change output. Each input has its own SHRINCS key.

Use Python 3.14 and the pinned [SHRINCSnet node](https://github.com/shrincsnet/bitcoin-dev/tree/52785a92f5cbfa7af4be66354b151d7717b0b38f) to independently rederive the addresses, verify signatures and proofs, and check that changing another input's amount or the recipient amount invalidates each signature.

```sh
git init /tmp/shrincsnet-node
git -C /tmp/shrincsnet-node fetch --depth 1 https://github.com/shrincsnet/bitcoin-dev.git 52785a92f5cbfa7af4be66354b151d7717b0b38f
git -C /tmp/shrincsnet-node checkout --detach FETCH_HEAD
python3 -B tests/Signer/verify.py /tmp/shrincsnet-node /tmp/shrincsnet-signer-vectors.json
```

Pass `--recovery-v2` instead of the signer fixture filename to print the independently derived v2 recovery vectors.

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

The interpreter explicitly enables P2MR and both Hashcover flags. It accepts all four three-input transactions and rejects 36 variants with changes to another prevout amount, payment amount or the Merkle proof. These tests run offline. They exercise script checks, while the connected wallet separately validates the network checkpoint.
