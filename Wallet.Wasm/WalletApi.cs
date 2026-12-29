using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using NBitcoin;
using NBitcoin.Crypto;
using NBitcoin.Policy;

namespace Wallet.Wasm;

internal static class WalletApi
{
    internal const int MaxInputs = 50;
    private const long MaxMoney = 2_100_000_000_000_000;
    private const int StandardMaxVsize = 100_000;
    private const int MaxPsbtLength = 1_000_000;
    internal const ScriptVerify ValidationFlags = ScriptVerify.ShrincsnetHashstone;

    private enum PaymentAction { Quote, Sign, ExportPsbt, ImportPsbt }
    private static SignetKeys? active;

    public static string Invoke(string json, IShrincsState? state = null)
    {
        WalletReply reply;
        try
        {
            if (json.Length > 20_000_000)
                throw new WalletInputException("The transaction request is too large.");
            using var document = JsonDocument.Parse(json);
            var request = document.RootElement;
            CheckProfile(request);
            reply = ReadString(request, "op", 16) switch
            {
                "create" => Create(),
                "restore" => Restore(ReadString(request, "words", 320)),
                "lock" => Lock(),
                "addresses" => Addresses(RequireWallet(), request),
                "watch" => Watch(RequireWallet(), request),
                "tree" => Tree(RequireWallet(), request),
                "inspect" => Inspect(request),
                "quote" => Payment(RequireWallet(), request, PaymentAction.Quote),
                "sign" => Payment(RequireWallet(), request, PaymentAction.Sign, state),
                "exportPsbt" => Payment(RequireWallet(), request, PaymentAction.ExportPsbt),
                "importPsbt" => Payment(RequireWallet(), request, PaymentAction.ImportPsbt),
                _ => throw new WalletInputException("Unsupported wallet action.")
            };
        }
        catch (WalletInputException error)
        {
            reply = new(false, Error: error.Message);
        }
        catch (Exception error) when (error is JsonException or FormatException or ArgumentException or
                                      InvalidOperationException or OverflowException or IOException)
        {
            reply = new(false, Error: "The wallet request is invalid.");
        }
        catch (CryptographicException)
        {
            reply = new(false, Error: "Cryptographic verification failed. Discard this transaction.");
        }
        return JsonSerializer.Serialize(reply, WalletJson.Default.WalletReply);
    }

    private static void CheckProfile(JsonElement request)
    {
        if (request.TryGetProperty("policy", out _) || request.TryGetProperty("changePolicy", out _) ||
            request.TryGetProperty("profile", out _) && ReadString(request, "profile", 32) != SignetKeys.Profile)
            throw new WalletInputException("This build supports only the restarted Hashstone signet.");
    }

    private static WalletReply Create()
    {
        byte[] entropy = RandomNumberGenerator.GetBytes(16);
        try
        {
            var mnemonic = new Mnemonic(Wordlist.English, entropy);
            Replace(new SignetKeys(mnemonic));
            return ActiveReply(words: mnemonic.ToString());
        }
        finally
        {
            CryptographicOperations.ZeroMemory(entropy);
        }
    }

    private static WalletReply Restore(string words)
    {
        var mnemonic = new Mnemonic(words.ToLowerInvariant(), Wordlist.English);
        if (mnemonic.Words.Length != 12)
            throw new WalletInputException("Enter the wallet's 12 English recovery words.");
        if (!mnemonic.IsValidChecksum)
            throw new WalletInputException("The recovery words did not pass the BIP39 checksum.");
        Replace(new SignetKeys(mnemonic));
        return ActiveReply();
    }

    private static WalletReply ActiveReply(string? words = null) =>
        new(true, Id: RequireWallet().Id, Words: words, Profile: SignetKeys.Profile);

    private static WalletReply Lock()
    {
        Replace(null);
        return new(true);
    }

    private static SignetKeys RequireWallet() => active ?? throw new WalletInputException("Unlock the wallet first.");

    private static void Replace(SignetKeys? next)
    {
        active?.Dispose();
        active = next;
    }

    private static WalletReply Addresses(SignetKeys keys, JsonElement request)
    {
        uint branch = (uint)ReadInteger(request, "branch", 0, 1);
        uint start = (uint)ReadInteger(request, "start", 0, SignetKeys.MaxIndex);
        int count = (int)ReadInteger(request, "count", 1, 1000);
        SignetKeys.Validate(branch, checked(start + (uint)count - 1));
        if (request.TryGetProperty("cache", out var cache) &&
            cache.ValueKind == JsonValueKind.String)
            keys.ImportAddressCache(branch, start, count, cache.GetString()!);
        var addresses = new string[count];
        for (int i = 0; i < count; i++)
            addresses[i] = keys.Output(branch, start + (uint)i).Address;
        return new(true, Addresses: addresses, Cache: keys.ExportAddressCache(branch, start, count));
    }

    private static WalletReply Watch(SignetKeys keys, JsonElement request)
    {
        if (!request.TryGetProperty("addresses", out var array) || array.ValueKind != JsonValueKind.Array ||
            array.GetArrayLength() is < 1 or > 2_000)
            throw new WalletInputException("Export between 1 and 2,000 watch-only addresses.");
        var descriptors = new WalletDescriptorView[array.GetArrayLength()];
        int index = 0;
        foreach (var item in array.EnumerateArray())
        {
            CheckProfile(item);
            uint branch = (uint)ReadInteger(item, "branch", 0, 1);
            uint position = (uint)ReadInteger(item, "index", 0, SignetKeys.MaxIndex);
            descriptors[index++] = new(branch, position, keys.Output(branch, position).WatchDescriptor());
        }
        return new(true, Descriptors: descriptors);
    }

    private static WalletReply Tree(SignetKeys keys, JsonElement request)
    {
        uint branch = (uint)ReadInteger(request, "branch", 0, 1);
        uint index = (uint)ReadInteger(request, "index", 0, SignetKeys.MaxIndex);
        return keys.Output(branch, index).DescribeTree(branch, index);
    }

    private static WalletReply Inspect(JsonElement request)
    {
        string hex = ReadString(request, "hex", 8_000_000);
        if (!Transaction.TryParse(hex, Bitcoin.Instance.Shrincsnet, out var tx) ||
            !tx.ToHex().Equals(hex, StringComparison.OrdinalIgnoreCase))
            throw new WalletInputException("Could not read the raw transaction.");
        return WalletInspection.TransactionDetails(tx, request);
    }

    internal static WalletReply OfflinePayment(SignetKeys keys, JsonElement request, IShrincsState? state = null)
    {
        CheckProfile(request);
        if (ReadString(request, "format", 48) != "canopy-792cf696/1" ||
            !request.GetProperty("stateful").GetBoolean() || !request.GetProperty("exactInputs").GetBoolean())
            throw new WalletInputException("Expected an exact stateful payment on the Hashstone signet.");
        var psbt = ReadString(request, "psbt", MaxPsbtLength);
        var action = state is null ? PaymentAction.ExportPsbt : PaymentAction.Sign;
        var reply = Payment(keys, request, action, state);
        if (state is null && reply.Psbt != psbt)
            throw new WalletInputException("The unsigned PSBT differs from the reviewed payment.");
        return reply;
    }

    private static WalletReply Payment(SignetKeys keys, JsonElement request, PaymentAction action, IShrincsState? state = null)
    {
        string address = ReadString(request, "address", 90);
        Script recipient = Destination(address);
        long amount = ReadInteger(request, "amount", 0, MaxMoney);
        long rate = ReadInteger(request, "rate", 1, 1000);
        var leaf = WalletLeafPolicy.Resolve(ReadString(request, "mode", 24).ToLowerInvariant());
        bool stateful = request.TryGetProperty("stateful", out var option) && option.GetBoolean();
        if (stateful && !leaf.Signers.Contains("shrincs"))
            throw new WalletInputException("Choose a path that uses SHRINCS for compact signing.");
        if (stateful && action == PaymentAction.Sign && state is null)
            throw new WalletInputException("Compact SHRINCS requires an external signer with protected state.");

        uint changeIndex = (uint)ReadInteger(request, "changeIndex", 0, SignetKeys.MaxIndex);
        var changeOutput = keys.Output(1, changeIndex);
        if (recipient == changeOutput.ScriptPubKey && amount != 0)
            throw new WalletInputException("Choose a destination distinct from the pending change address.");

        bool exactInputs = request.TryGetProperty("exactInputs", out var exact) && exact.GetBoolean();
        var coins = ReadCoins(request, exactInputs);
        var plan = Plan(keys, recipient, changeOutput, amount, coins, rate, leaf, exactInputs, stateful);
        int weight = WalletInspection.TransactionWeight(plan.Transaction);
        int vsize = plan.Vsize;
        string? hex = null;
        string? txid = null;
        string? psbt = null;
        string[]? prevoutScripts = null;
        if (action != PaymentAction.Quote)
        {
            var outputs = plan.Inputs.Select(input => input.Output).ToArray();
            TxOut[] prevouts = ResolvePrevouts(plan.Inputs.Select(input => input.Coin).ToList(), outputs);
            var unsigned = plan.Transaction;
            unsigned.RemoveSignatures();
            var proposal = unsigned.CreatePSBT(Bitcoin.Instance.Shrincsnet);
            for (int i = 0; i < plan.Inputs.Count; i++)
            {
                proposal.Inputs[i].WitnessUtxo = prevouts[i];
                proposal.Inputs[i].AddHashcoverPath(plan.Inputs[i].Path);
            }

            if (action != PaymentAction.ExportPsbt)
            {
                if (action == PaymentAction.Sign)
                {
                    if (stateful && proposal.ToBase64() != ReadString(request, "psbt", MaxPsbtLength))
                        throw new WalletInputException("The unsigned PSBT differs from the reviewed payment.");
                    Sign(keys, proposal, plan.Inputs, stateful ? state : null);
                }
                else
                    ImportSignatures(ReadString(request, "psbt", MaxPsbtLength), proposal, plan.Inputs, prevouts, stateful);
                var transaction = proposal.ExtractHashcoverTransaction(ValidationFlags);
                int finalSize = transaction.GetVirtualSize();
                if (stateful)
                {
                    weight = CheckCompactWitnesses(plan.Inputs, transaction, weight);
                    vsize = (weight + 3) / 4;
                }
                if (finalSize != vsize || WalletInspection.TransactionWeight(transaction) != weight ||
                    finalSize > StandardMaxVsize ||
                    transaction.Check() != TransactionCheckResult.Success ||
                    plan.Fee < finalSize * rate ||
                    plan.Total - transaction.TotalOut.Satoshi != plan.Fee)
                    throw new CryptographicException("Final transaction failed wallet checks.");
                for (int i = 0; i < prevouts.Length; i++)
                {
                    if (!HashcoverWitnessPolicy.IsStandard(prevouts[i].ScriptPubKey, transaction.Inputs[i].WitScript, ValidationFlags))
                        throw new CryptographicException("A witness exceeds Hashstone relay policy.");
                }
                prevoutScripts = prevouts.Select(prevout => prevout.ScriptPubKey.ToHex()).ToArray();
                hex = transaction.ToHex();
                txid = transaction.GetHash().ToString();
            }
            psbt = proposal.ToBase64();
        }

        return new(true, Amount: plan.Amount, Fee: plan.Fee, Total: plan.Total, Change: plan.Change,
            Vsize: vsize, Weight: weight, Inputs: plan.Inputs.Count, Stateful: stateful,
            Selected: plan.Inputs.Select(input =>
                new SelectedCoin(input.Coin.Outpoint.Hash.ToString(), input.Coin.Outpoint.N)).ToArray(),
            Hex: hex, Txid: txid, Psbt: psbt, PrevoutScripts: prevoutScripts,
            InputSpending: plan.Inputs.Select(input => new WalletInputSpendView(
                input.Coin.Outpoint.Hash.ToString(), input.Coin.Outpoint.N, input.Leaf.Mode,
                input.Leaf.Name, input.WitnessSize, input.SignatureSizes)).ToArray());
    }

    private static PaymentPlan Plan(SignetKeys keys, Script recipient, WalletOutput changeOutput,
        long amount, List<SpendCoin> coins, long rate, WalletLeafPolicy leaf, bool exactInputs, bool stateful)
    {
        var transaction = Bitcoin.Instance.Shrincsnet.CreateTransaction();
        transaction.Version = 2;
        var payment = transaction.Outputs.Add(Money.Satoshis(amount), recipient);
        long minimumPayment = payment.GetDustThreshold().Satoshi;
        if (amount > 0 && amount < minimumPayment)
            throw new WalletInputException("Increase the amount above the destination's dust threshold.");

        var selected = new List<InputSpendPlan>();
        long total = 0;
        foreach (var coin in coins)
        {
            if (selected.Count == MaxInputs)
            {
                if (amount == 0)
                    throw new WalletInputException("Send a smaller amount to spend at most 50 inputs at once.");
                break;
            }

            var output = keys.Output(coin.Branch, coin.Index);
            var path = output.GetSpendPath(leaf);
            var sizes = leaf.SignatureSizes(stateful ? ShrincsReservation.MaxSignatureSize : ShrincsPublicKey.StatelessSignatureSize);
            var witness = path.CreateWitness(sizes.Select(size => new byte[size]).ToArray());
            long beforeFee = transaction.GetVirtualSize() * rate;
            transaction.Inputs.Add(coin.Outpoint).WitScript = witness;
            long afterFee = transaction.GetVirtualSize() * rate;
            if (!exactInputs && coin.Value <= afterFee - beforeFee)
            {
                transaction.Inputs.RemoveAt(transaction.Inputs.Count - 1);
                continue;
            }
            selected.Add(new(coin, leaf, output, path, sizes, witness.ToBytes().Length));
            total += coin.Value;
            if (total > MaxMoney)
                throw new WalletInputException("The selected funding amount exceeds the Bitcoin supply.");
            if (!exactInputs && amount != 0 && total - amount >= transaction.GetVirtualSize() * rate)
                break;
        }

        int finalSize = transaction.GetVirtualSize();
        long noChangeFee = finalSize * rate;
        if (total - noChangeFee < (amount == 0 ? minimumPayment : amount))
            throw new WalletInputException(exactInputs
                ? "The selected coins cannot cover the amount and fee."
                : "Insufficient funds for the amount and fee using up to 50 spendable inputs.");
        if (amount == 0)
        {
            payment.Value = Money.Satoshis(total - noChangeFee);
            return new(transaction, selected, total, payment.Value.Satoshi, noChangeFee, 0, finalSize);
        }

        var change = transaction.Outputs.Add(Money.Zero, changeOutput.ScriptPubKey);
        int vsize = transaction.GetVirtualSize();
        long fee = vsize * rate;
        long changeValue = total - amount - fee;
        if (changeValue >= change.GetDustThreshold().Satoshi)
        {
            change.Value = Money.Satoshis(changeValue);
            return new(transaction, selected, total, amount, fee, changeValue, vsize);
        }

        transaction.Outputs.RemoveAt(1);
        return new(transaction, selected, total, amount, total - amount, 0, finalSize);
    }

    private static TxOut[] ResolvePrevouts(List<SpendCoin> coins, WalletOutput[] outputs)
    {
        var prevouts = new TxOut[coins.Count];
        var parsed = new Dictionary<uint256, Transaction>();
        for (int i = 0; i < coins.Count; i++)
        {
            var coin = coins[i];
            uint256 hash = coin.Outpoint.Hash;
            if (!parsed.TryGetValue(hash, out var funding))
            {
                if (string.IsNullOrEmpty(coin.Raw) || coin.Raw.Length > 8_000_000 ||
                    !Transaction.TryParse(coin.Raw, Bitcoin.Instance.Shrincsnet, out funding) ||
                    !funding.ToHex().Equals(coin.Raw, StringComparison.OrdinalIgnoreCase) || funding.GetHash() != hash)
                    throw new WalletInputException("Could not verify a funding transaction from the network.");
                parsed.Add(hash, funding);
            }
            if (coin.Outpoint.N >= funding.Outputs.Count)
                throw new WalletInputException("A funding output is missing.");
            var prevout = funding.Outputs[coin.Outpoint.N];
            if (prevout.Value.Satoshi != coin.Value || prevout.ScriptPubKey != outputs[i].ScriptPubKey)
                throw new WalletInputException("A funding output does not match the derived wallet address or amount.");
            prevouts[i] = prevout;
        }

        return prevouts;
    }

    private static int CheckCompactWitnesses(List<InputSpendPlan> plans, Transaction transaction, int weight)
    {
        var seen = new HashSet<(ShrincsPublicKey Key, byte Height, ulong Index)>();
        for (int i = 0; i < plans.Count; i++)
        {
            var plan = plans[i];
            int stackIndex = Array.IndexOf(plan.Leaf.Signers, "shrincs");
            var witness = transaction.Inputs[i].WitScript;
            var signature = witness.GetUnsafePush(stackIndex);
            if (!ShrincsReservation.TryCompact(signature, out var leaf))
                throw new WalletInputException("The selected path needs a compact SHRINCS signature with default sighash.");
            var key = plan.Output.KeysFor(plan.Leaf).Shrincs;
            if (!seen.Add((key, leaf.Height, leaf.Index)))
                throw new WalletInputException("A SHRINCS reservation was repeated in this transaction.");
            int difference = plan.SignatureSizes[stackIndex] - signature.Length;
            plan.SignatureSizes[stackIndex] = signature.Length;
            plans[i] = plan with { WitnessSize = plan.WitnessSize - difference };
            weight -= difference;
        }
        return weight;
    }

    private static void Sign(SignetKeys keys, PSBT proposal, IReadOnlyList<InputSpendPlan> plans, IShrincsState? state)
    {
        var reservations = state is null ? null : plans.Select(plan =>
            keys.Reserve(state, plan.Output.KeysFor(plan.Leaf).Shrincs)).ToArray();
        var pq = new Dictionary<WalletKeySlot, ShrincsPrivateKey>();
        try
        {
            for (int i = 0; i < plans.Count; i++)
            {
                var plan = plans[i];
                var input = proposal.Inputs[i];
                var signatures = new List<byte[]>(plan.Leaf.Signers.Length);
                foreach (string signer in plan.Leaf.Signers)
                {
                    signatures.Add(signer switch
                    {
                        "schnorr" => SignSchnorr(keys, input, plan),
                        "p521" => SignP521(keys, input, plan),
                        "shrincs" => SignShrincs(keys, input, plan, pq, reservations?[i]),
                        _ => throw new InvalidOperationException("Unsupported wallet signer.")
                    });
                }
                input.FinalizeHashcover(plan.Path, signatures, ValidationFlags);
            }
        }
        finally
        {
            foreach (var key in pq.Values)
                key.Dispose();
        }
    }

    private static byte[] SignSchnorr(SignetKeys keys, PSBTInput input, InputSpendPlan plan)
    {
        using var ordinary = keys.Schnorr(plan.Coin.Branch, plan.Coin.Index, plan.Leaf.SeparateKeys);
        return input.SignHashcover(plan.Path, ordinary).ToBytes();
    }

    private static byte[] SignP521(SignetKeys keys, PSBTInput input, InputSpendPlan plan)
    {
        using var key = keys.P521(plan.Coin.Branch, plan.Coin.Index, plan.Leaf.SeparateKeys);
        return input.SignHashcover(plan.Path, key).ToBytes();
    }

    private static byte[] SignShrincs(SignetKeys keys, PSBTInput input, InputSpendPlan plan,
        Dictionary<WalletKeySlot, ShrincsPrivateKey> cache, ShrincsReservation? reservation)
    {
        var slot = new WalletKeySlot(plan.Coin.Branch, plan.Coin.Index, plan.Leaf.SeparateKeys);
        if (!cache.TryGetValue(slot, out var key))
        {
            key = keys.Shrincs(slot.Branch, slot.Index, slot.Separate);
            cache.Add(slot, key);
        }
        return input.SignHashcover(plan.Path, key, state: reservation).ToBytes();
    }

    private static void ImportSignatures(string base64, PSBT approved,
        IReadOnlyList<InputSpendPlan> plans, TxOut[] prevouts, bool stateful)
    {
        var imported = PSBT.Load(Convert.FromBase64String(base64), Bitcoin.Instance.Shrincsnet);
        if (!imported.GetGlobalTransaction().ToBytes().AsSpan().SequenceEqual(approved.GetGlobalTransaction().ToBytes()))
            throw new WalletInputException("The PSBT transaction differs from the reviewed payment.");

        for (int i = 0; i < plans.Count; i++)
        {
            var plan = plans[i];
            var input = imported.Inputs[i];
            var approvedPrevout = prevouts[i];
            if (input.WitnessUtxo is { } witnessUtxo && !Matches(witnessUtxo, approvedPrevout) ||
                input.NonWitnessUtxo is { } funding && (funding.GetHash() != input.PrevOut.Hash ||
                    input.PrevOut.N >= funding.Outputs.Count || !Matches(funding.Outputs[input.PrevOut.N], approvedPrevout)) ||
                !Script.IsNullOrEmpty(input.FinalScriptSig))
                throw new WalletInputException("The PSBT contains different funding data or an unexpected scriptSig.");

            int[] signatureSizes = plan.SignatureSizes;
            byte[]?[] signatures;
            if (input.FinalScriptWitness is { } witness)
            {
                if (witness.PushCount != signatureSizes.Length + 2)
                    throw new WalletInputException("The PSBT does not use the reviewed P2MR spending path.");
                signatures = Enumerable.Range(0, signatureSizes.Length).Select(witness.GetUnsafePush).ToArray();
            }
            else
            {
                if (input.GetHashcoverPaths().Any(other =>
                    other.Leaf.Script != plan.Path.Leaf.Script ||
                    !other.ControlBlockBytes.AsSpan().SequenceEqual(plan.Path.ControlBlockBytes) ||
                    other.Annex is not null))
                    throw new WalletInputException("The PSBT contains a different P2MR spending path.");
                var leafKeys = plan.Output.KeysFor(plan.Leaf);
                signatures = plan.Leaf.Signers.Select(signer => signer switch
                {
                    "schnorr" => input.GetHashcoverSignature(plan.Path, leafKeys.Schnorr)?.ToBytes(),
                    "p521" => input.GetHashcoverSignature(plan.Path, leafKeys.P521)?.ToBytes(),
                    "shrincs" => input.GetHashcoverSignature(plan.Path, leafKeys.Shrincs)?.ToBytes(),
                    _ => throw new InvalidOperationException("Unsupported wallet signer.")
                }).ToArray();
            }

            var stack = new byte[signatureSizes.Length][];
            for (int j = 0; j < signatureSizes.Length; j++)
            {
                var signature = signatures[j];
                bool compact = stateful && plan.Leaf.Signers[j] == "shrincs";
                if (signature is null || (compact ? !ShrincsReservation.TryCompact(signature, out _) :
                    signature.Length != signatureSizes[j] || plan.Leaf.Signers[j] == "shrincs" && signature[0] != byte.MaxValue))
                    throw new WalletInputException(signatureSizes.Length > 1
                        ? "The PSBT needs every signature for the reviewed path using the default sighash."
                        : "The PSBT needs a signature for the reviewed path using the default sighash.");
                stack[j] = signature;
            }
            if (input.FinalScriptWitness is { } finalWitness && finalWitness != plan.Path.CreateWitness(stack))
                throw new WalletInputException("The PSBT does not use the reviewed P2MR spending path.");
            approved.Inputs[i].FinalizeHashcover(plan.Path, stack, ValidationFlags);
        }

        static bool Matches(TxOut a, TxOut b) => a.Value == b.Value && a.ScriptPubKey == b.ScriptPubKey;
    }

    internal static Script Destination(string address)
    {
        try
        {
            var parsed = BitcoinAddress.Create(address, Bitcoin.Instance.Shrincsnet);
            if (parsed is BitcoinWitPubKeyAddress or BitcoinWitScriptAddress or TaprootAddress or BitcoinP2MRAddress)
                return parsed.ScriptPubKey;
        }
        catch (FormatException)
        {
            throw new WalletInputException("Enter a valid tb1q, tb1p or tb1z address.");
        }

        throw new WalletInputException("Enter a supported tb1q, tb1p or tb1z address.");
    }

    private static List<SpendCoin> ReadCoins(JsonElement request, bool exactInputs)
    {
        if (!request.TryGetProperty("coins", out var array) || array.ValueKind != JsonValueKind.Array ||
            array.GetArrayLength() > 2000)
            throw new WalletInputException("Select at most 2,000 candidate funding outputs.");
        if (exactInputs && array.GetArrayLength() > MaxInputs)
            throw new WalletInputException("Select at most 50 coins.");

        var coins = new List<SpendCoin>();
        var seen = new HashSet<OutPoint>();
        foreach (var item in array.EnumerateArray())
        {
            string id = ReadString(item, "txid", 64);
            if (id.Length != 64 || !uint256.TryParse(id, out var hash) || hash == uint256.Zero)
                throw new WalletInputException("A funding transaction ID is invalid.");
            var outpoint = new OutPoint(hash, (uint)ReadInteger(item, "vout", 0, uint.MaxValue - 1));
            if (!seen.Add(outpoint))
                throw new WalletInputException("The funding outputs contain a duplicate.");

            long value = ReadInteger(item, "value", 1, MaxMoney);
            uint branch = (uint)ReadInteger(item, "branch", 0, 1);
            uint index = (uint)ReadInteger(item, "index", 0, SignetKeys.MaxIndex);
            CheckProfile(item);
            string? raw = item.TryGetProperty("raw", out var rawValue) && rawValue.ValueKind == JsonValueKind.String
                ? rawValue.GetString()
                : null;
            coins.Add(new(outpoint, value, branch, index, raw));
        }
        if (coins.Count == 0)
            throw new WalletInputException("No spendable outputs found.");

        return coins.OrderByDescending(coin => coin.Value)
            .ThenBy(coin => coin.Outpoint.Hash)
            .ThenBy(coin => coin.Outpoint.N)
            .ToList();
    }

    private static string ReadString(JsonElement objectValue, string property, int limit)
    {
        if (objectValue.ValueKind == JsonValueKind.Object && objectValue.TryGetProperty(property, out var value) &&
            value.ValueKind == JsonValueKind.String && value.GetString() is { Length: > 0 } content &&
            content.Length <= limit)
            return content;
        throw new WalletInputException("The wallet request has a missing or invalid field.");
    }

    private static long ReadInteger(JsonElement objectValue, string property, long min, long max)
    {
        if (objectValue.ValueKind == JsonValueKind.Object && objectValue.TryGetProperty(property, out var value) &&
            value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out long number) && number >= min && number <= max)
            return number;
        throw new WalletInputException(property == "rate"
            ? "Enter a whole fee rate between 1 and 1,000 sat/vB."
            : "The wallet request has a missing or invalid amount or index.");
    }

    private sealed record SpendCoin(OutPoint Outpoint, long Value, uint Branch, uint Index, string? Raw);
    private sealed record InputSpendPlan(SpendCoin Coin, WalletLeafPolicy Leaf, WalletOutput Output,
        HashcoverSpendPath Path, int[] SignatureSizes, int WitnessSize);
    private sealed record PaymentPlan(Transaction Transaction, List<InputSpendPlan> Inputs,
        long Total, long Amount, long Fee, long Change, int Vsize);
}

internal sealed class WalletInputException(string message) : Exception(message);

internal sealed record WalletReply(bool Ok, string? Error = null, string? Id = null, string? Words = null,
    string[]? Addresses = null, long? Amount = null, long? Fee = null, long? Total = null, long? Change = null,
    int? Vsize = null, int? Inputs = null, SelectedCoin[]? Selected = null, string? Hex = null, string? Txid = null,
    string? Psbt = null, bool? Stateful = null,
    string? Address = null, uint? Branch = null, uint? Index = null, string? Root = null, string? ScriptPubKey = null,
    WalletLeafView[]? Leaves = null, int? Weight = null, string[]? PrevoutScripts = null,
    [property: JsonPropertyName("inputDetails")] WalletInputView[]? InputDetails = null,
    [property: JsonPropertyName("outputs")] WalletOutputView[]? OutputDetails = null,
    WalletDerivationView? Derivation = null, string? Profile = null, WalletInputSpendView[]? InputSpending = null,
    WalletDescriptorView[]? Descriptors = null, string? Cache = null);

internal sealed record SelectedCoin(string Txid, uint Vout);

internal sealed record WalletInputSpendView(string Txid, uint Vout, string Mode,
    string PathName, int WitnessSize, int[] SignatureSizes);

internal sealed record WalletDescriptorView(uint Branch, uint Index, string Descriptor);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(WalletReply))]
internal sealed partial class WalletJson : JsonSerializerContext;
