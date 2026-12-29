# Canopy compact signer

This is an experimental signer for **SHRINCSnet test coins only**. It uses a dedicated TPM 2.0 NV index and an encrypted file to reserve compact SHRINCS signatures. It never broadcasts. The browser remains able to sign statelessly.

## Decide whether to use it

- Start here only for a **new wallet**. The signer generates its own 12 English test words. No command enrolls imported words or resets a counter. A seed alone cannot establish that an earlier copy never signed.
- Use one trusted host, one physical TPM, one file and one writer. Never use a second stateful signer for the same keys. A VM snapshot or a copyable TPM emulator cannot provide this guarantee. The simulator is for testing only.
- The TPM protects the progress of the state file. Signing keys are derived in the process and in any browser into which you import the words. A compromised host, a second signer using the words, or a TPM that can be rolled back is outside this protection. This is not a hardware wallet.
- If any requirement is unavailable, create or restore the wallet in the browser and leave compact signing off. This works without a TPM.

## Prerequisites

Build from the wallet root with PowerShell 7 and .NET 10. Set `NBitcoinSource` to an absolute path for a compatible local fork, or use the pinned checkout.

```sh
pwsh -File scripts/prepare-nbitcoin.ps1
dotnet build -c Release Wallet.Signer
```

The signer uses [Microsoft.TSS](https://www.nuget.org/packages/Microsoft.TSS/2.1.1) via Windows TBS or Linux `/dev/tpmrm0`. Access and NV command permissions vary by machine. A trusted TPM administrator must provide a **dedicated, previously unwritten** NV index. The signer neither provisions nor deletes indices. Never repurpose a system or third-party index.

| Setting | Required value |
| --- | --- |
| Handle | Eight hexadecimal digits in `01000000` through `01ffffff`, without a prefix |
| Type and name algorithm | Extend, SHA-256, 32 bytes |
| Attributes | `extend`, `authread`, `authwrite`, `noDA` only. In particular `orderly` must be clear. |
| Authorization | A separate random 16–32 byte secret, supplied interactively as 32–64 hex digits |

The examples below use placeholders. Substitute your dedicated handle and absolute paths. Use a private local directory outside the web root and source checkout. Avoid synced folders and terminal logging. A new enrollment permanently advances the TPM index. There is no undo. Cancelling before confirmation leaves it untouched.

## Enroll once

```sh
dotnet run -c Release --no-build --project Wallet.Signer -- new <index> <new-state-file>
```

Confirm with `CREATE` and enter the NV authorization. Record the test words privately. Restore them in Canopy to get the matching addresses. Keep the original file and TPM together. Do not retry enrollment with the same index if interrupted.

## Sign a reviewed payment

1. In Canopy choose SHRINCS or the combined path. Check **Use a stateful SHRINCS signer (PSBT)** and review the maximum size, total fee, destination and change.
2. Select **Download Canopy request**. The JSON contains a Base64 PSBT, payment details, input paths and raw funding transactions. It contains no words or counters. Treat it as sensitive transaction history. The standalone PSBT download is for other compatible signers.
3. On the trusted host run the command below. Enter the test words when prompted. The signer rebuilds the exact PSBT, including fee, change and selected inputs. Compare the recipient, amount, fee, path and change with your intent. Only type `SIGN` to authorize that payment, then enter the NV authorization.
4. Copy the signed Base64 PSBT into **Import signed PSBT** in the same Canopy review and verify it. Check the actual size and effective fee rate before choosing whether to broadcast. Collecting another signature consumes another reservation, even for an identical transaction.

```sh
dotnet run -c Release --no-build --project Wallet.Signer -- sign <index> <state-file> <canopy-sign.json>
```

Both commands require an interactive terminal. Neither the recovery words nor the NV authorization belong on the command line.

## What survives a restart

Each distinct 48-byte SHRINCS public key has 32 compact reservations. The combined path has a separate key. The encrypted file records the next unused position, including exhaustion. Its AES-GCM key derives from the wallet seed with an application-specific HKDF label. Enrollment starts with a random [NV extension](https://trustedcomputinggroup.org/wp-content/uploads/TPM-2.0-1.83-Part-1-Architecture.pdf#page=264). Each change commits the new encrypted record to the TPM, flushes it to disk, and verifies both copies of the commitment. The signer holds an exclusive file handle and completes **all** reservations before producing signatures.

A crash may burn reservations or leave the file behind the TPM. Previously returned signatures, abandoned payments and chain reorganizations never undo those reservations. No transaction or `OP_RETURN` can prove that all copies of an unpublished signature were destroyed. See the [BIP 363 state guide](https://github.com/SHRINCS/bips/blob/19e39029f73ff8a1b096ec67798d8d9675955406/bip-0363/docs/state.md).

**If the file is lost, out of date or damaged, the TPM is lost, or the key is exhausted, use a new stateless review.** Never initialize replacement state for the old keys. The [recovery words](../docs/recovery.md) still restore normal spending on all four paths. A fresh address has fresh keys. The browser cannot authenticate another signer's storage behavior.
