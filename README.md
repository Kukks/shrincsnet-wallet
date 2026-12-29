# Canopy for SHRINCSnet

Canopy is a browser wallet for the [Hashstone signet](https://shrincsnet.com/). Use fresh test words and test coins only. This experimental network restarted with a new signet challenge. Its old balances and history did not carry over. A browser with a previous wallet can create a new one without erasing its previous data.

## Run locally

Use Git, PowerShell 7 and .NET SDK 10.0.301 with its browser WASM workload. Run these commands from the repository root.

```sh
dotnet workload install wasm-tools --version 10.0.301
pwsh -File scripts/build.ps1
python -m http.server 8150 --bind 127.0.0.1 --directory dist
```

Open [Canopy on localhost](http://127.0.0.1:8150/). The release build compiles the signer ahead of time. It pins [Kukks/NBitcoin at 8714917](https://github.com/Kukks/NBitcoin/tree/871491766c349de1e1dee41e854a91d15f48b19a) and applies the [C2 compatibility patch](scripts/hashstone.patch) in a dedicated checkout under `.deps/`. The preparation script checks the exact resulting changes and stops on a mismatch. The browser build needs no signing server for normal payments.

To build and test directly against the local fork, set `$env:NBitcoinSource = 'C:/Git/NBitcoin-shrincs'` in the PowerShell session before running the build or the native tests. The build references that source without changing the checkout. Leave the variable unset to use the pinned patch.

## What secures an address?

Every receive and change address commits to the same four P2MR spending alternatives. Each branch has its own keys. The combined branch uses three additional keys.

| Path | Required signatures | Default signature bytes per input |
| --- | --- | ---: |
| Schnorr | BIP 340 | 64 |
| P-521 | P-521 Schnorr | 132 |
| SHRINCS | SHRINCS | 5,777 |
| Schnorr + P-521 + SHRINCS | All three | 5,973 |

**Any one path can spend the output.** Canopy selects the combined path by default. This choice applies to the transaction you sign. The single-key paths remain valid, so the address does not enforce three signatures or guarantee post-quantum security.

Create a wallet or enter 12 English test words. Keep the words somewhere safe. The demo vault normally reopens in the same browser without a password. Anyone who can use that browser profile can open it. Add a password in Settings to require unlocking. Browser storage can disappear and is unsuitable as a backup. The [recovery guide](docs/recovery.md) gives the paths, key formats, tree, address vectors and scan limits.

## Payments and signatures

For each payment, review the destination, path, selected inputs, change and fee. Confirmed coins are selected by default. An unconfirmed parent can disappear. Canopy fetches and checks the selected funding transactions before signing, exporting or accepting a PSBT. The browser verifies the final transaction locally before enabling broadcast. The address and witness inspectors show the scripts, control blocks and signatures.

The browser signs statelessly. For compact signatures, start a new wallet with the [local TPM signer](Wallet.Signer/README.md) and restore its test words in Canopy. Select a path containing SHRINCS, check **Use a stateful SHRINCS signer (PSBT)**, review and choose **Download Canopy request**. The standalone PSBT download is for other compatible signers. NBitcoin uses proprietary fields for the spending path. Import the signed PSBT and verify its size and effective fee rate before broadcasting.

The compact review budgets up to 1,031 SHRINCS bytes per input. The approved fee stays fixed even if the signer uses fewer bytes. Each SHRINCS key allows 32 compact reservations. The first signature is 548 bytes. A signer must permanently reserve a one-time leaf **before** signing. A dropped transaction, an abandoned PSBT or a reorg never frees that reservation. An `OP_RETURN` could only describe a published transaction and cannot account for unpublished signatures. Canopy adds no such output. See the [signer integration and state requirements](tests/Signer/README.md#stateful-signing).

If the signer is missing, exhausted or uncertain about its state, return to the payment form, clear the option and review the new stateless fee. Restoring words alone does not restore the state counter.

## Network and proposals

Canopy checks the common signet genesis and the restarted network's block 1 before discovery. It uses [SHRINCSnet Electrum and Esplora](https://shrincsnet.com/) for chain data. These services can observe address queries and provide incomplete information. The checks distinguish the chain but do not validate its entire history. Test coins are available from the [faucet](https://faucet.shrincsnet.com/).

| Proposal | What Canopy uses |
| --- | --- |
| [BIP 360](https://github.com/bitcoin/bips/blob/master/bip-0360.mediawiki) | P2MR witness v2 outputs with a script tree and no key path |
| [BIP 363 submission](https://github.com/bitcoin/bips/pull/2407) | SHRINCS stateless and compact signatures, including the 32-bit wire index cap |
| [Tapscript C2 draft](https://github.com/bitcoin-hashstone/bips/blob/8d59a4c3c6c27efced5787d1cfd1ecf293539473/bip-tapscript-c2.md) | Leaf version `0xc2`, signature checks by key length and per-scheme validation costs |
| [P-521 Schnorr draft](https://github.com/bitcoin-hashstone/bips/blob/8d59a4c3c6c27efced5787d1cfd1ecf293539473/bip-p521-schnorr.md) | Packed 66-byte keys and 132-byte signatures |

These are experimental proposals. C2 and P-521 are unnumbered in the linked drafts. The [deployed signet code](https://github.com/shrincsnet/bitcoin-dev/blob/8067cc7d2e93995eff81c93a8f2fd43a24282ccf/src/script/script.h) charges 160 validation units for compact SHRINCS and 750 for stateless. The later C2 draft uses 250 and 1,000. Canopy selects the deployed rules. The reference-vector runner tests the draft separately. These charges are validation costs, separate from transaction fees.

## Verify

Use Node.js 24 and run the [native, browser and independent reference checks](tests/Signer/README.md). The browser tests use Chromium and mocked network responses, including the broadcast endpoint.
