# Canopy for SHRINCSnet

A browser wallet for the [SHRINCSnet signet](https://shrincsnet.com/). It derives receive and change addresses, tracks test coins, and spends through either a Schnorr or a SHRINCS leaf. Use a fresh test mnemonic. The wallet supports test coins only.

[Open the wallet on GitHub Pages](https://kukks.github.io/shrincsnet-wallet/)

## Build and run

Install .NET SDK 10.0.301, Git and PowerShell 7. Install the browser WASM workload and build from the repository root.

```sh
dotnet workload install wasm-tools --version 10.0.301
pwsh -File scripts/build.ps1
python -m http.server 8150 --bind 127.0.0.1 --directory dist
```

Open [the local wallet](http://127.0.0.1:8150/). The build fetches a pinned [NBitcoin fork revision](https://github.com/Kukks/NBitcoin/tree/6c5e3a6a24d99ec3953e73102ad9892f097cba71) based on [NBitcoin PR #1398](https://github.com/MetacoSA/NBitcoin/pull/1398). GitHub Actions publishes the same `dist/` layout to GitHub Pages.

The JavaScript tests use Node.js 24.

```sh
node --test tests/network.test.mjs tests/network-controller.test.mjs tests/vault.test.mjs
```

## Wallet policy and recovery

The key trees start from the same 12-word English BIP39 mnemonic with an empty BIP39 passphrase. The Schnorr tree uses BIP32 at `m/1212433201'/1'/2'/1850'/branch/index`. The SHRINCS tree uses the domain-separated hash-only derivation from the HD experiment at `m/1212433201'/1'/2'/1850'/branch'/0'`. Branch 0 receives payments and branch 1 takes change. The purpose and network coordinates are specific to this experiment.

The hash-only tree starts at HMAC-SHA512 with ASCII key "Bitcoin SHRINCS seed" and the full 64-byte BIP39 seed as its message. Split the result into 32 bytes of key and 32 bytes of chain code. Each hardened step uses HMAC-SHA512 with the parent chain code and message `0x00 || parent key || uint32_be(index | 0x80000000)`, with the same split. The first 48 bytes of HMAC-SHA512 with ASCII key "Bitcoin SHRINCS keygen" and the terminal key as its message seed a depth-31 unbalanced SHRINCS key. Keeping the PQ hierarchy independent prevents a hypothetical break of an exposed BIP32 account key from deriving the corresponding PQ key.

Each output commits to two depth-one P2MR leaves with version `0xc0`. One verifies Schnorr. The other drops a tag derived from the child BIP32 chain code and verifies SHRINCS through `OP_CHECKSHRINCS`. A branch shares one SHRINCS key across its addresses. Its per-address tags prevent repetition of the PQ sibling hash in normal Schnorr witnesses, while spends through the SHRINCS leaf reveal the shared branch public key. Schnorr **or** SHRINCS authorizes spending. Anyone who compromises the Schnorr key and can reconstruct its proof can spend through that leaf.

Record the recovery words outside the browser. The optional local password encrypts the saved words with AES-GCM after PBKDF2-SHA256 with 600,000 iterations. This password unlocks browser storage and does not change the derived keys. An unlocked session holds signing material in memory and wallet signing runs in a dedicated .NET WASM worker. Locking clears the active session. SHRINCS signatures use the stateless mode every time, including after restore.

Discovery looks for 20 unused addresses after the last address with transaction history, on both receive and change branches. It also checks through this browser's saved issuance positions for the wallet. It scans at most 500 addresses per branch and issues through index 479 to leave room for the lookahead. On another browser, recovery can miss activity beyond a gap of 20 unused addresses. An unpaid address has no chain history and the mnemonic alone cannot tell whether it was issued.

## Network and fees

The adapter reads the [SHRINCSnet explorer API](https://mempool.shrincsnet.com/) directly, with the signet genesis and the chain's Hashcover activation block at height 1850 pinned. The explorer sees your IP address and the addresses the wallet queries. The checks rely on the explorer's responses. Activity uses its recent transaction page per address. The balance and discovery use the separate address and UTXO endpoints. Signing verifies the selected prevouts against their raw funding transactions and spends confirmed unspent outputs. The review shows the actual signature-path fee and change. Restored stateless SHRINCS signatures are 5,777 bytes each, so that path costs more in fees than Schnorr.

The site must be trusted when it is loaded. A publisher who can replace the hosted JavaScript or WASM can change what happens to an unlocked seed. Paths under the same GitHub Pages host share a browser origin, so sibling Pages projects on that host can access the encrypted vault and other origin storage. Use a test-only recovery phrase and verify the source or run your own local build when experimenting.

The wallet uses the Hashcover rules deployed on SHRINCSnet. The network also runs a separate proposal with leaf versions `0xc2` and `0xc4`. Its tripwire applies to `0xc4`. See the [network specification](https://shrincsnet.com/llms-full.txt) and the [pinned Hashcover opcode draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-checkshrincs.md).

## Verify the signer

The native fixture exercises three inputs, both spend paths, send max, recovery and invalid prevouts. Both spend paths were also verified using the C++ interpreter from the pinned node. To independently verify the emitted signatures, use Python 3.14 and the pinned SHRINCSnet Bitcoin functional test framework.

```sh
dotnet run -c Release --project tests/Signer -- .deps/public-vectors.json
git init .deps/shrincsnet-reference
git -C .deps/shrincsnet-reference fetch --depth 1 https://github.com/shrincsnet/bitcoin-dev.git 52785a92f5cbfa7af4be66354b151d7717b0b38f
git -C .deps/shrincsnet-reference checkout --detach FETCH_HEAD
python tests/Signer/verify.py .deps/shrincsnet-reference .deps/public-vectors.json
```

With a built `dist/`, the Playwright tests exercise the real browser WASM runtime and the UI. The UI test uses simulated network responses and verifies the broadcast handoff with synthetic test fixtures.

```sh
npm install --no-save --no-package-lock playwright@1.61.1
npx playwright install chromium
node scripts/build-smoke.mjs dist
node tests/wallet.browser.mjs dist
```