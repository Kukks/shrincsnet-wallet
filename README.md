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

Open [the local wallet](http://127.0.0.1:8150/). The build fetches a pinned [NBitcoin fork revision](https://github.com/Kukks/NBitcoin/tree/c858c375a6c806da63beac4cdeedbece12caa627) based on [NBitcoin PR #1399](https://github.com/MetacoSA/NBitcoin/pull/1399). GitHub Actions publishes the same `dist/` layout to GitHub Pages.

The release build compiles .NET ahead of time to speed up SHRINCS key generation. In a single-worker Chromium measurement on Windows, generating the first 40 unique receive and change keys took about 22 seconds with ahead-of-time compilation and 78 seconds with the interpreter. One new key took about 0.54 seconds with ahead-of-time compilation. These measurements exclude network discovery. The runtime payload is about 12 MB with gzip in this test build. Actual transfer size and key generation time vary by host and device.

Run the JavaScript unit and integration tests with Node.js 24.

```sh
node --test tests/*.test.mjs
```

## Wallet policy and recovery

New wallets use the [Canopy v2 recovery profile](docs/recovery-v2.md). One 12-word English BIP39 mnemonic derives two independent key trees with an empty BIP39 passphrase. Schnorr uses BIP32 at `m/1212433201'/1'/0'/1850'/branch/index`. SHRINCS uses hardened-only derivation at `m/360'/1'/1850'/branch'/index'`. Branch `0` receives payments and branch `1` takes change. Every address has its own Schnorr and SHRINCS key. The P2MR explorer shows the paths under **Key derivation**.

Each P2MR address commits to two leaves, and either Schnorr or SHRINCS can authorize a spend. Record the recovery profile with the 12 words. Use the [Canopy v1 profile](docs/recovery-v1.md) for original wallets. It reconstructs the tagged leaves and shared SHRINCS branch keys. The two profiles derive separate wallets from the same words. In Settings, choose **Open per-address wallet** or **Open original wallet** to switch between them.

Canopy saves new and restored demo wallets in this browser and reopens them on refresh. IndexedDB stores encrypted recovery data alongside a nonextractable AES-GCM key. Older records that contain only the words open as Canopy v1. Anyone with access to this browser profile can open the demo wallet. Use a disposable test phrase and keep a copy of the recovery words and profile before clearing site data or switching browsers.

Settings can show the recovery words, close the session, remove the saved wallet, or add password protection. Adding a password replaces the browser-key vault with AES-GCM encryption using PBKDF2-SHA256 and 600,000 iterations. Existing password-protected wallets still require their password. The storage mode leaves derived keys and addresses unchanged. Signing runs in a dedicated .NET WASM worker, and SHRINCS uses stateless signatures every time, including after restore.

Canopy encrypts its saved dashboard data in this browser and keeps a separate copy for each recovery profile. Closing the session hides the dashboard until you reopen the wallet. **Remove wallet from browser** clears the saved views for both profiles. Adding password protection clears the views associated with the previous vault.

Discovery uses a gap of 20 unused addresses on each branch and scans through this browser's saved issuance positions. Canopy v2 starts monitoring its current receive address while filling the rest of the address gap. A newly created wallet can display the receive address and incoming payments during discovery. Restored wallets check history to choose the first unused receive address. Payment review waits for the full scan. [Recovery limits](docs/recovery-v1.md#recover-or-watch)

On supported devices, short-lived, same-origin Web Workers share the signer’s native WASM download, initialize the active Canopy v2 test profile from the recovery phrase, and return authenticated batches of public keys to the signer. Canopy closes the helpers after discovery or cancellation, and the signer can finish deriving addresses on its own if a helper fails.

Settings exports public Hashcover descriptors. Canopy v2 exports one fixed descriptor per watched address, ordered by receive index and then change index. Export again to give a watcher a longer range. Canopy v1 exports two ranged descriptors, one for each branch. Keep these exports private to avoid linking your addresses.

In payment review, use **Partially signed transaction (PSBT)** to download the draft for a compatible signer or import a signed Base64 PSBT. Canopy verifies the funding transactions again, accepts signatures only for the exact reviewed transaction and leaf, then runs the NBitcoin Hashcover interpreter before presenting the broadcast confirmation. Signed transactions can also be downloaded as a finalized PSBT. The app uses stateless SHRINCS or Schnorr signatures with the default sighash for its wallet templates.

Use **Coin control** to choose individual unspent outputs. Each output shows its value, receive or change position, confirmation status, and funding outpoint. A manual selection uses exactly those outputs for the payment. **Send maximum** uses their combined value minus the fee. The review lists the selected outpoints before signing, and you can return to automatic selection at any time.

## Network and fees

Choose **Faucet** on the balance card to request test coins to your current receiving address through the official SHRINCSnet faucet API. Canopy fetches current limits when you open the dialog and sends the address and amount when you press **Request test coins**. If the in-app request is unavailable, the dialog and Receive both link to the [SHRINCSnet faucet](https://faucet.shrincsnet.com/) with your receiving address filled in.

Canopy checks the SHRINCSnet genesis and Hashcover activation block at height 1850. It subscribes to address script hashes in batches through [SHRINCSnet Electrum](https://shrincsnet.com/) and updates the visible wallet when subscriptions change. If Electrum is unavailable, the [explorer API](https://mempool.shrincsnet.com/) refreshes issued and pending addresses while the wallet is visible. The same API provides funding transactions and transaction details. These services can see your IP address and track the addresses or script hashes the wallet queries.

After reopening a wallet, Canopy can show the last saved balance, activity and watched addresses while discovery runs in the background. The **Saved** status marks data that may be out of date. You can enter a payment draft during sync. Canopy needs fresh network data before it can review the payment.

Wallet activity shows up to 25 recent transactions per watched address. Unconfirmed funds appear separately in the wallet and Receive dialog. Spending uses confirmed outputs by default. Enable **Allow unconfirmed inputs** in the payment form to use outputs still in mempool. A parent transaction can disappear from the mempool, making any spending transaction invalid until its parent is accepted again. Before signing or accepting a PSBT, Canopy checks each selected funding transaction against its transaction ID, amount and wallet script. The review shows the actual signature-path fee and change. Stateless SHRINCS signatures are 5,777 bytes each, so that path costs more in fees than Schnorr.

The site must be trusted when it is loaded. A publisher who can replace the hosted JavaScript or WASM can change what happens to an unlocked seed. Paths under the same GitHub Pages host share a browser origin, so sibling Pages projects on that host can access browser vault data and use the key for an automatically reopened demo wallet. Use a test-only recovery phrase and verify the source or run your own local build when experimenting.

The workspace lists all watched receive and change addresses, including unused lookahead addresses. Select one to inspect its committed TapTree, opcodes and Merkle proofs. Open a pending or confirmed wallet transaction, or inspect a locally signed payment, to see the raw witness elements for each input. A script path is labeled only when its proof matches the input's previous output script. The wallet uses the Hashcover rules deployed on SHRINCSnet. The network also runs a separate proposal with leaf versions `0xc2` and `0xc4`. Its tripwire applies to `0xc4`. See the [network specification](https://shrincsnet.com/llms-full.txt) and the [pinned Hashcover opcode draft](https://github.com/bitcoin-hashcover/bips/blob/4419bc3d6027cd6222b1774e1b37e110b4c41a2a/bip-checkshrincs.md).

## Verify the signer

The native fixtures exercise three inputs, both spend paths, watch-only reconstruction, PSBTs, recovery and invalid prevouts. The Canopy v2 spend includes independent SHRINCS keys for two receive indices and one change index. Both profiles' spend paths were verified using the C++ interpreter from the pinned node. To independently verify the emitted signatures, use Python 3.14 and the pinned SHRINCSnet Bitcoin functional test framework.

```sh
dotnet run -c Release --project tests/Signer -- .deps/public-vectors.json
git init .deps/shrincsnet-reference
git -C .deps/shrincsnet-reference fetch --depth 1 https://github.com/shrincsnet/bitcoin-dev.git 52785a92f5cbfa7af4be66354b151d7717b0b38f
git -C .deps/shrincsnet-reference checkout --detach FETCH_HEAD
python tests/Signer/verify.py .deps/shrincsnet-reference .deps/public-vectors.json
```

With a built `dist/`, the Playwright tests exercise the real browser WASM runtime and the UI. They cover wallet creation in one click, encrypted recovery, the saved dashboard and payment drafts during background sync, PSBT import and export, both signature paths, live-style mempool updates, watched addresses, and transaction witness details. The tests use simulated network data and intercept the broadcast handoff.

```sh
npm install --no-save --no-package-lock playwright@1.61.1
npx playwright install chromium
node scripts/build-smoke.mjs dist
node tests/wallet.browser.mjs dist
node tests/faucet.browser.mjs dist
node tests/showcase.browser.mjs dist
node tests/coins.browser.mjs dist
```

### Measure initial discovery

Run the benchmark with the same Playwright installation. Pass two built directories to compare them or one to measure that build.

```sh
node scripts/bench-discovery.mjs path/to/baseline-dist dist
```

The benchmark uses a fixed public v2 mnemonic, real Chromium WASM workers, and synthetic Electrum and explorer responses. It measures the first QR, first subscription, all 40 address derivations and subscriptions, and full sync from wallet creation and again on reload. It compares a digest of the 40 script hashes across builds and reports peak workers, native WASM requests and downloads, and uncompressed framework traffic over localhost. `CANOPY_BENCH_RUNS` sets the number of samples per device hint. `CANOPY_BENCH_DEVICES` defaults to `1/8,8/8,8/2` and sets the reported core count and memory in GB without throttling the host or limiting its memory.
