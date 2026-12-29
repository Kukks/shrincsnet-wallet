# Verify Canopy

Run from the wallet root with .NET 10.0.301, PowerShell 7, Git and Node 24. All transactions and phrases in this suite are public test data. These tests never require faucet coins or broadcast permissions.

```sh
pwsh -File scripts/prepare-nbitcoin.ps1
node --test tests/*.test.mjs
dotnet run -c Release --project tests/Signer -- .deps/native.json
dotnet run -c Release --project tests/Signer -- --c2-vectors
```

The native runner checks the [independently derived addresses](recovery.json), six distinct keys, watch descriptors, wallet cache, coin selection, reviewed amounts, PSBT round trips and valid and invalid signatures. It writes synthetic spend vectors to the optional output path. The last command downloads two SHA-256-pinned, 200-case [Hashstone C2 suites](https://github.com/bitcoin-hashstone/bips/tree/hashstone/bip-tapscript-c2) from the proposal repository. It tests the signet weights at `671fbe6` and the newer draft at `8d59a4c` independently.

## Stateful signing

The [native signer](../../Wallet.Signer/README.md) accepts `canopy-sign.json` downloads for SHRINCS and the combined path. The file format `canopy-792cf696/1` binds an exact input set, raw parents, branch and index, payment amount, recipient, path, fee rate, change index and unsigned PSBT to a compact request. `WalletApi.OfflinePayment` rebuilds the proposed transaction before confirmation and checks it again before allocating. The browser sends no seed, counter or reservation.

The native tests use generated test keys, an in-memory test allocator and real encrypted files with a simulated anchor. They check concurrent allocation, interruption, wrong words, corruption, stale restores and exhaustion. Test doubles are unsuitable for personal keys.

To exercise TPM commands, start a fresh disposable [Microsoft TPM 2.0 reference simulator](https://github.com/microsoft/ms-tpm-20-ref/tree/ee21db0a941decd3cac67925ea3310873af60ab3) on loopback with two consecutive unused ports. For a command port of 32751, run `dotnet run -c Release --project tests/Signer -- --tpm-sim 32751`. This test assumes exclusive control, defines test NV indices, power cycles the simulator and stops it. Never point it at a shared simulator, forwarded service or a physical device.

A compatible external signer must apply the following rules.

1. Parse the Base64 PSBT and verify its unsigned transaction and each input's funding output. The proprietary NBitcoin `GetHashcoverPaths()` field identifies the selected C2 leaf and control block. Match them to the signer's known [key paths](../../docs/recovery.md). Confirm payment details on the signer.
2. Maintain one writer per serialized 48-byte SHRINCS public key, across every device and wallet copy. Use durable, tamper-resistant storage with rollback protection. Before returning from `ReserveLeaf(key, 32)`, atomically commit the next unused reservation and record exhaustion when issuing index 31. Counters start at zero only on keys known to be new. A key with missing or uncertain state must return no reservation. A restored mnemonic alone cannot establish that the key is new.
3. Reserve all required leaves before signing. Keep every reservation consumed after a partial failure, PSBT abandonment, fee replacement or reorg. The wallet wraps reservations in single-use objects bound to the exact key. Its in-session checks do not replace the authority's durable checks across restarts. A storage failure or exhaustion requires a fresh stateless review.
4. Sign with default sighash. The key versions are 0 for Schnorr, 3 for SHRINCS and 4 for P-521. Use the SHRINCS context `bitcoin/tapscript`. Return a signed PSBT with all required signatures. For the combined path the finalized witness order is SHRINCS, P-521, Schnorr, tapscript, control block. The browser rechecks the reviewed transaction, signature mode, fee, maximum size, witness and path before broadcast.

The browser cannot certify how an external signer protects its state. Neither an `OP_RETURN` nor the signature's own index accounts for every unpublished signature. Consult the [BIP 363 state management guide](https://github.com/SHRINCS/bips/blob/19e39029f73ff8a1b096ec67798d8d9675955406/bip-0363/docs/state.md).

The [compact browser fixture](compact.json) contains the exact exported request and a signed PSBT for public receive index 0 from [recovery.json](recovery.json). The synthetic input holds 120,000 sats. The payment sends 25,000 sats, returns change to index 0, and pays 978 sats at a 489 vB budget. The second compact leaf yields a 564-byte SHRINCS signature and 372 vB actual size. The native runner produces the corresponding vector for `changeIndex = 0`. Fresh signatures can vary without changing the payment.

## Browser

With the WASM workload and Chromium for Playwright 1.61.1 installed, build the release site and run every test against it. The [workflow](../../.github/workflows/pages.yml) also shows how to use a separate Playwright install via `WALLET_PLAYWRIGHT_MODULE`.

```sh
pwsh -File scripts/build.ps1
node scripts/build-smoke.mjs dist
node tests/wallet.browser.mjs dist
node tests/faucet.browser.mjs dist
node tests/showcase.browser.mjs dist
node tests/coins.browser.mjs dist
```

For a separate discovery benchmark run `node scripts/bench-discovery.mjs dist`. It compares all 40 subscriptions across simulated core counts, memory limits and reloads. The cold run times both the first address and full discovery. It checks progress at 20 addresses and again at readiness. The logged times include the full derivation. Set `CANOPY_BENCH_RUNS` to choose the number of repetitions.

## Independent signet checks

Use a clean source tree at [SHRINCSnet Bitcoin 8067cc7](https://github.com/shrincsnet/bitcoin-dev/tree/8067cc7d2e93995eff81c93a8f2fd43a24282ccf) as `$core` with its functional test framework and Python 3.14. Run the native runner above first. Python independently derives the roots, checks every input's script and proof, recomputes sighashes with the node's Python code, verifies signatures and compares the size, fee and change. Use `--recovery` as the second argument to print the public recovery fixture.

```sh
python3 -B tests/Signer/verify.py "$core" .deps/native.json
```

For the additional C++ interpreter and relay policy checks on Linux, use the node's build dependencies, CMake, Ninja, Boost and a C++23 compiler. Use a fresh build directory. The following links the verifier against the pinned node libraries.

```sh
build=.deps/verify-node
cmake -S "$core" -B "$build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_TESTS=OFF -DBUILD_BITCOIN_BIN=OFF -DBUILD_DAEMON=OFF -DBUILD_CLI=OFF \
  -DENABLE_WALLET=OFF -DENABLE_IPC=OFF -DWITH_EMBEDDED_ASMAP=OFF \
  -DCMAKE_CXX_FLAGS="-ffunction-sections -fdata-sections"
cmake --build "$build" --target bitcoin_common bitcoin_util bitcoin_consensus \
  bitcoin_clientversion bitcoin_crypto secp256k1
g++ -std=c++23 -O2 -I"$core/src" -I"$build/src" -I"$core/src/secp256k1/include" \
  tests/Signer/verify.cpp -Wl,--gc-sections -L"$build/lib" -L"$build/src/secp256k1/lib" \
  -Wl,--start-group -lbitcoin_common -lbitcoin_consensus -lbitcoin_util \
  -lbitcoin_clientversion -lbitcoin_crypto -lsecp256k1 -Wl,--end-group -pthread -o "$build/verify"
python3 -B tests/Signer/verify.py "$core" .deps/native.json "$build/verify"
```

The harness checks mandatory and standard script flags, transaction and witness standardness, and rejection of changed witnesses and funding values. It supplies synthetic prevouts in memory. A passing run demonstrates local interoperability with this node revision. It cannot establish that a public node has accepted a transaction.
