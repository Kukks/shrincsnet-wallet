using System.Text.Json;
using NBitcoin;
using NBitcoin.Crypto;
using Wallet.Wasm;

if (args is ["--tpm-sim", var port])
{
    ProtectedStateTests.Simulator(int.Parse(port));
    return;
}

if (args is ["--c2-vectors"])
{
    await HashstoneVectors.Verify();
    return;
}

const string Words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
Require(!Ok(Call(new { op = "restore", words = new Mnemonic(Wordlist.English, new byte[32]).ToString() })),
    "Reject a valid mnemonic with a word count other than 12.");
var restore = Call(new { op = "restore", words = Words });
Require(Ok(restore), "Public seed should restore.");
string id = restore.GetProperty("id").GetString()!;
Require(id is { Length: 32 } && !restore.TryGetProperty("words", out _) &&
    restore.GetProperty("profile").GetString() == SignetKeys.Profile, "Open only the Hashstone wallet.");
for (int i = 1; i <= 8; i++)
{
    Require(!Ok(Call(new { op = "restore", words = Words, profile = $"v{i}" })) &&
        !Ok(Call(new { op = "addresses", branch = 0, start = 0, count = 1, policy = $"v{i}" })),
        "Reject retired wallet requests instead of silently deriving a new address.");
}
Require(!Ok(Call(new { op = "rotatePolicy", policy = "v8" })), "Retired policy rotation is unavailable.");
Require(!Ok(Call(new { op = "restore", words = string.Join(" ", Enumerable.Repeat("abandon", 12)) })),
    "Reject a bad BIP39 checksum.");
Require(!Ok(Call(new { op = "watch", addresses = Array.Empty<object>() })), "Reject an empty watch export.");
Require(!Ok(Call(new { op = "addresses", branch = 2, start = 0, count = 1 })) &&
    !Ok(Call(new { op = "addresses", branch = 1, start = int.MaxValue, count = 2 })), "Enforce derivation bounds.");
var network = Bitcoin.Instance.Shrincsnet;
using var stream = typeof(Funding).Assembly.GetManifestResourceStream("Canopy.Recovery.json")!;
using var recovery = JsonDocument.Parse(stream);
Require(recovery.RootElement.GetProperty("words").GetString() == Words, "Use the public recovery fixture.");
foreach (var entry in recovery.RootElement.GetProperty("outputs").EnumerateArray())
{
    int branch = entry.GetProperty("branch").GetInt32(), index = entry.GetProperty("index").GetInt32();
    var tree = Call(new { op = "tree", branch, index });
    Require(Ok(tree) && tree.GetProperty("address").GetString() == entry.GetProperty("address").GetString() &&
        tree.GetProperty("root").GetString() == entry.GetProperty("root").GetString() &&
        tree.GetProperty("scriptPubKey").GetString() == "5220" + entry.GetProperty("root").GetString(),
        $"Recovery vector {branch}/{index} must match the independent implementation.");
    var leaves = tree.GetProperty("leaves").EnumerateArray().ToArray();
    Require(leaves.Length == 4 && leaves.All(leaf => leaf.GetProperty("version").GetInt32() == 0xc2 &&
        leaf.GetProperty("control").GetString()!.StartsWith("c3", StringComparison.Ordinal)) &&
        leaves.Select(leaf => leaf.GetProperty("script").GetString())
            .SequenceEqual(entry.GetProperty("scripts").EnumerateObject().Select(pair => pair.Value.GetString())),
        "All four scripts match the Hashstone node's reference keys.");
}
string[] receive = Addresses(0, 0, 2), change = Addresses(1, 0, 2);
Require(receive.Concat(change).Distinct().Count() == 4, "Receive and change slots have distinct addresses.");
Console.WriteLine($"Recovery verified for four addresses. First receive {receive[0]}.");

var destination = new Mnemonic(Words, Wordlist.English);
using var destKey = destination.DeriveExtKey().Derive(99).PrivateKey;
string address = destKey.PubKey.WitHash.GetAddress(Bitcoin.Instance.Shrincsnet).ToString();
var tx = Bitcoin.Instance.Shrincsnet.CreateTransaction();
tx.Inputs.Add(new OutPoint(uint256.One, 50));
tx.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(receive[0]));
tx.Outputs.Add(Money.Satoshis(45_000), WalletApi.Destination(receive[1]));
tx.Outputs.Add(Money.Satoshis(250_000), WalletApi.Destination(address));
string raw = tx.ToHex();
string txid = tx.GetHash().ToString();
var txB = tx.Clone();
txB.Inputs[0].PrevOut = new OutPoint(uint256.One, 51);
txB.Outputs[0].ScriptPubKey = WalletApi.Destination(change[0]);
string rawB = txB.ToHex();
string txidB = txB.GetHash().ToString();
var a = new Funding(txid, 0, 55_000, 0, 0, raw);
var b = new Funding(txid, 1, 45_000, 0, 1, raw);
var c = new Funding(txidB, 0, 55_000, 1, 0, rawB);
var vectors = new List<object>();
Require(!Ok(Payment("quote", address, 25_000, "hybrid", [a])), "A two-key path is unavailable.");

foreach (string mode in new[] { "schnorr", "shrincs" })
{
    var coins = new[] { a, b, c };
    var quote = Payment("quote", address, 115_000, mode, coins.Select(coin => coin with { raw = null }).ToArray());
    Require(Ok(quote) && quote.GetProperty("inputs").GetInt32() == 3 && !quote.TryGetProperty("hex", out _), "Quote must select valid inputs without signing.");
    var signed = Payment("sign", address, 115_000, mode, coins);
    Require(Ok(signed), "Synthetic funding outputs should sign.");
    foreach (string field in new[] { "amount", "fee", "total", "change", "vsize", "inputs", "selected" })
        Require(signed.GetProperty(field).GetRawText() == quote.GetProperty(field).GetRawText(), "Quote and sign must match.");

    var parsed = Transaction.Parse(signed.GetProperty("hex").GetString()!, Bitcoin.Instance.Shrincsnet);
    int vsize = parsed.GetVirtualSize();
    int sigsize = mode == "shrincs" ? ShrincsPublicKey.StatelessSignatureSize : 64;
    Require(parsed.Inputs.All(input => input.WitScript.PushCount == 3 &&
        input.WitScript.GetUnsafePush(0).Length == sigsize && input.WitScript.GetUnsafePush(2).Length == 65),
        "Both leaves must use valid witness lengths.");
    Require(parsed.GetHash().ToString() == signed.GetProperty("txid").GetString() &&
        parsed.Outputs[0].Value.Satoshi == 115_000 && parsed.Outputs[1].ScriptPubKey == WalletApi.Destination(change[1]) &&
        155_000 - parsed.TotalOut.Satoshi == vsize * 2, "Check outputs, serialized txid and exact fee.");
    var prevoutObjects = parsed.Inputs.Select(input =>
        (input.PrevOut.Hash == tx.GetHash() ? tx : txB).Outputs[input.PrevOut.N]).ToArray();
    Require(VerifyInputs(parsed, prevoutObjects), "All inputs pass the native Hashstone interpreter.");

    string[] prevoutScripts = signed.GetProperty("prevoutScripts").EnumerateArray().Select(p => p.GetString()!).ToArray();
    var inspected = Call(new { op = "inspect", hex = parsed.ToHex(), prevoutScripts });
    var details = inspected.GetProperty("inputDetails").EnumerateArray().ToArray();
    Require(inspected.GetProperty("weight").GetInt32() is int weight && ((weight + 3) / 4) == vsize &&
        details.Length == 3 && details.All(input => input.GetProperty("path").GetString() == "p2mr-script"),
        "Inspect each witness and weight using its exact P2MR prevout.");
    Require(details[0].GetProperty("witness")[0].GetString()!.Length == sigsize * 2 &&
        inspected.GetProperty("outputs")[0].GetProperty("value").GetInt32() == 115_000,
        "Display the full signature without changing the Bitcoin transaction.");
    Require(!Call(new { op = "inspect", hex = parsed.ToHex() }).GetProperty("inputDetails")[0].TryGetProperty("path", out _),
        "Without a prevout, display the raw witness without inferring the spend type.");
    var otherPrevouts = prevoutScripts.ToArray();
    otherPrevouts[0] = WalletApi.Destination(receive[0]).ToHex();
    if (otherPrevouts[0] == prevoutScripts[0])
        otherPrevouts[0] = WalletApi.Destination(receive[1]).ToHex();
    Require(!Call(new { op = "inspect", hex = parsed.ToHex(), prevoutScripts = otherPrevouts })
        .GetProperty("inputDetails")[0].TryGetProperty("path", out _),
        "A witness with a mismatched prevout is unclassified.");

    var draft = Payment("exportPsbt", address, 115_000, mode, coins);
    Require(Ok(draft) && !draft.TryGetProperty("hex", out _), "The unsigned PSBT accompanies the same quote.");
    string draftBase64 = draft.GetProperty("psbt").GetString()!;
    var unsigned = PSBT.Parse(draftBase64, network);
    Require(unsigned.Inputs.All(input => !input.IsFinalized() && input.GetHashcoverPaths().Count() == 1) &&
        unsigned.GetGlobalTransaction().GetHash() == parsed.GetHash(), "The export includes the reviewed path for each input.");
    Require(!Ok(Payment("importPsbt", address, 115_000, mode, coins, draftBase64)), "Reject an unsigned PSBT.");

    if (mode == "schnorr")
    {
        using var keys = new SignetKeys(new Mnemonic(Words, Wordlist.English));
        for (int i = 0; i < unsigned.Inputs.Count; i++)
        {
            var input = unsigned.Inputs[i];
            Funding coin = coins.Single(candidate => candidate.txid == input.PrevOut.Hash.ToString() &&
                candidate.vout == input.PrevOut.N);
            using var key = keys.Schnorr(coin.branch, coin.index);
            input.SignHashcover(input.GetHashcoverPaths().Single(), key);
        }
        Require(Ok(Payment("importPsbt", address, 115_000, mode, coins, unsigned.ToBase64())),
            "Accept a compatible signed PSBT with partial signatures for every reviewed input.");
    }

    string signedBase64 = signed.GetProperty("psbt").GetString()!;
    var imported = Payment("importPsbt", address, 115_000, mode, coins, signedBase64);
    Require(Ok(imported) && imported.GetProperty("hex").GetString() == parsed.ToHex(),
        "Accept a finalized PSBT that matches the transaction and approved path.");
    Require(!Ok(Payment("importPsbt", address, 115_001, mode, coins, signedBase64)), "Reject changed recipient amount.");

    var corrupted = PSBT.Parse(signedBase64, network);
    var pushes = Enumerable.Range(0, 3).Select(i => corrupted.Inputs[0].FinalScriptWitness!.GetUnsafePush(i).ToArray()).ToArray();
    pushes[2][1] ^= 1;
    corrupted.Inputs[0].FinalScriptWitness = new WitScript(pushes);
    Require(!VerifyInputs(corrupted.ExtractTransaction(), prevoutObjects) &&
        !Ok(Payment("importPsbt", address, 115_000, mode, coins, corrupted.ToBase64())), "Reject a changed Merkle proof.");
    pushes[2][1] ^= 1;
    pushes[0][1] ^= 1;
    corrupted.Inputs[0].FinalScriptWitness = new WitScript(pushes);
    Require(!Ok(Payment("importPsbt", address, 115_000, mode, coins, corrupted.ToBase64())), "Reject a changed signature.");
    corrupted = PSBT.Parse(signedBase64, network);
    var wrong = prevoutObjects[0].Clone();
    wrong.Value += Money.Satoshis(1);
    corrupted.Inputs[0].WitnessUtxo = wrong;
    Require(!Ok(Payment("importPsbt", address, 115_000, mode, coins, corrupted.ToBase64())), "Reject changed PSBT funding value.");

    Console.WriteLine($"{mode}: three inputs, {vsize} vB, {vsize * 2} sats fee.");
    var prevouts = prevoutObjects.Select(output => Convert.ToHexStringLower(output.ToBytes())).ToArray();
    var inputs = parsed.Inputs.Select(input => coins.Single(coin =>
        coin.txid == input.PrevOut.Hash.ToString() && coin.vout == input.PrevOut.N))
        .Select(coin => new { coin.branch, coin.index });
    vectors.Add(new { mode, hex = parsed.ToHex(), prevouts, vsize, inputs });
}

var max = Payment("sign", address, 0, "schnorr", [a, b]);
Require(Ok(max) && max.GetProperty("change").GetInt64() == 0 &&
    max.GetProperty("amount").GetInt64() + max.GetProperty("fee").GetInt64() == 100_000, "Send max spends all selected coins.");

var tinyFunding = tx.Clone();
tinyFunding.Outputs[1].Value = Money.Satoshis(1);
var tiny = b with { txid = tinyFunding.GetHash().ToString(), value = 1, raw = tinyFunding.ToHex() };
Funding[] chosen = [tiny, c];
var chosenQuote = Payment("quote", address, 25_000, "schnorr", chosen, exactInputs: true);
Require(Ok(chosenQuote) && chosenQuote.GetProperty("inputs").GetInt32() == 2 &&
    chosenQuote.GetProperty("total").GetInt64() == 55_001, "Manual payment budgets both selected inputs, including a one-sat coin.");
var chosenDraft = Payment("exportPsbt", address, 25_000, "schnorr", chosen, exactInputs: true);
var chosenSigned = Payment("sign", address, 25_000, "schnorr", chosen, exactInputs: true);
Require(Ok(chosenDraft) && Ok(chosenSigned), "Export and sign with the exact selected coins.");
foreach (string field in new[] { "amount", "fee", "total", "change", "vsize", "inputs", "selected" })
    Require(chosenQuote.GetProperty(field).GetRawText() == chosenSigned.GetProperty(field).GetRawText() &&
        chosenDraft.GetProperty(field).GetRawText() == chosenSigned.GetProperty(field).GetRawText(),
        "Manual selection must survive quote, export and signing.");
var chosenTx = Transaction.Parse(chosenSigned.GetProperty("hex").GetString()!, network);
Require(chosenTx.Inputs.Select(input => input.PrevOut).SequenceEqual(
    new[] { new OutPoint(txB.GetHash(), c.vout), new OutPoint(tinyFunding.GetHash(), tiny.vout) }),
    "The signed transaction contains precisely the reviewed outpoints.");
Require(PSBT.Parse(chosenDraft.GetProperty("psbt").GetString()!, network).GetGlobalTransaction().GetHash() == chosenTx.GetHash(),
    "The draft preserves the reviewed transaction.");
string chosenPsbt = chosenSigned.GetProperty("psbt").GetString()!;
Require(Payment("importPsbt", address, 25_000, "schnorr", chosen, chosenPsbt, exactInputs: true).GetProperty("hex").GetString() ==
    chosenTx.ToHex(), "PSBT import preserves the exact selected transaction.");
Require(!Ok(Payment("importPsbt", address, 25_000, "schnorr", [a, c], chosenPsbt, exactInputs: true)),
    "Reject a PSBT signed with a different set of coins.");
var chosenMax = Payment("quote", address, 0, "schnorr", chosen, exactInputs: true);
Require(Ok(chosenMax) && chosenMax.GetProperty("inputs").GetInt32() == 2 &&
    chosenMax.GetProperty("change").GetInt64() == 0 &&
    chosenMax.GetProperty("amount").GetInt64() + chosenMax.GetProperty("fee").GetInt64() == 55_001,
    "Send max spends the exact selected set.");
Require(!Ok(Payment("quote", address, 55_001, "schnorr", chosen, exactInputs: true)),
    "Manual selection fails when its total cannot cover fees.");
Require(!Ok(Payment("quote", address, 25_000, "schnorr", Enumerable.Repeat(a, 51).ToArray(), exactInputs: true)),
    "Reject manual selection above the input count limit.");
var sharedFunding = Payment("sign", address, 25_000, "schnorr", [b with { raw = null }, a], exactInputs: true);
Require(Ok(sharedFunding) && Transaction.Parse(sharedFunding.GetProperty("hex").GetString()!, network).Inputs
    .Select(input => input.PrevOut).SequenceEqual(new[] { new OutPoint(tx.GetHash(), a.vout), new OutPoint(tx.GetHash(), b.vout) }),
    "Sign both selected outputs in stable order when they share one raw funding transaction.");

Require(!Ok(Payment("sign", address, 50_000, "schnorr", [a with { value = 60_000 }])), "Reject a funding amount mismatch.");
Require(!Ok(Payment("sign", address, 50_000, "schnorr", [a with { raw = rawB }])), "Reject a funding transaction hash mismatch.");
Require(!Ok(Payment("sign", address, 50_000, "schnorr", [a with { index = 9 }])), "Reject an output derivation mismatch.");
Require(!Ok(Payment("sign", address, 50_000, "schnorr", [a with { raw = null }])), "Require the selected funding transaction.");
Require(!Ok(Payment("quote", address, 50_000, "schnorr", [a, a])), "Reject duplicate outpoints.");
Require(!Ok(Payment("quote", address, 2, "schnorr", [a])), "Reject dust.");
Require(!Ok(Payment("quote", address, 65_000, "schnorr", [a])), "Reject insufficient funding.");
Require(!Ok(Payment("quote", destKey.PubKey.WitHash.GetAddress(Network.Main).ToString(), 50_000, "schnorr", [a])),
    "Reject a mainnet destination.");
Require(Ok(Call(new { op = "lock" })) && !Ok(Call(new { op = "addresses", branch = 0, start = 10, count = 2 })),
    "Lock clears the unlocked wallet.");
Require(Ok(Call(new { op = "restore", words = Words })) && Addresses(0, 0, 2).SequenceEqual(receive),
    "Recover exactly the same addresses.");

VerifyPaths(Words, address, vectors);
VerifyCompact(Words, address, a, vectors);
ProtectedStateTests.Run();
if (args.Length != 0)
    File.WriteAllText(args[0], JsonSerializer.Serialize(vectors));
Console.WriteLine($"Passed recovery, cache, inspection, funding, PSBT, coin selection and {vectors.Count} spend vectors.");

static JsonElement Call(object request)
{
    using var document = JsonDocument.Parse(WalletApi.Invoke(JsonSerializer.Serialize(request)));
    return document.RootElement.Clone();
}

static bool Ok(JsonElement result) => result.GetProperty("ok").GetBoolean();

static void VerifyCompact(string words, string address, Funding coin, List<object> vectors)
{
    const string all = "schnorr-p521-shrincs";
    const string single = "shrincs";
    var network = Bitcoin.Instance.Shrincsnet;
    using var keys = new SignetKeys(new Mnemonic(words, Wordlist.English));
    var secondParent = Transaction.Parse(coin.raw!, network);
    secondParent.Inputs[0].PrevOut = new OutPoint(uint256.One, 77);
    var second = coin with { raw = secondParent.ToHex(), txid = secondParent.GetHash().ToString() };
    var store = new TestAllocator();
    int changeIndex = 1;
    var key = keys.Output(0, 0).KeysFor(WalletLeafPolicy.Resolve(single)).Shrincs;

    JsonElement Pay(string op, string mode, Funding[] coins, IShrincsState? state = null, string? psbt = null,
        bool stateful = true, int amount = 25_000)
    {
        var request = new { op, address, amount, mode, coins, psbt, stateful, exactInputs = true, rate = 2, changeIndex };
        using var doc = JsonDocument.Parse(WalletApi.Invoke(JsonSerializer.Serialize(request), state));
        return doc.RootElement.Clone();
    }

    Require(!Ok(Pay("sign", single, [coin])), "Browser signing must fail closed when no state allocator exists.");
    Require(!Ok(Pay("quote", "p521", [coin])), "Stateful mode requires a SHRINCS leaf.");
    Require(!Ok(Pay("sign", single, [coin with { value = 99_000 }], store)), "Verify funding before allocation.");
    var draft = Pay("exportPsbt", single, [coin], store);
    var quote = Pay("quote", single, [coin], store);
    Require(Ok(draft) && Ok(quote) && store.Calls == 0, "Reviewing and exporting cannot consume a leaf.");
    Require(quote.GetProperty("inputSpending")[0].GetProperty("signatureSizes")[0].GetInt32() == 1031,
        "Budget the deepest compact signature.");
    Require(!Ok(Pay("importPsbt", single, [coin], psbt: draft.GetProperty("psbt").GetString())),
        "Do not accept an unsigned draft.");
    var approved = draft.GetProperty("psbt").GetString()!;
    Require(!Ok(Pay("sign", single, [coin], store, approved, amount: 25_001)) && store.Calls == 0,
        "Bind the external signer to the approved draft before allocating.");
    Require(!Ok(Pay("sign", all, [coin], store, approved)) && store.Calls == 0,
        "Do not switch paths during signing.");
    Require(!Ok(Pay("sign", single, [coin], store)) && store.Calls == 0, "A protected signer must receive the reviewed PSBT.");
    var first = Check(single, [coin], [548]);
    Require(first.GetProperty("vsize").GetInt32() < quote.GetProperty("vsize").GetInt32() &&
        first.GetProperty("fee").GetInt64() == quote.GetProperty("fee").GetInt64(),
        "Using a shorter witness changes the effective rate without changing the approved fee.");
    Require(!Ok(Pay("importPsbt", single, [coin], psbt: first.GetProperty("psbt").GetString(), stateful: false)),
        "An imported compact signature cannot change a stateless review.");
    store.Next[key] = 0;
    Require(!Ok(Pay("sign", single, [coin], store, approved)), "Reject a repeated reservation even with a newly derived private key.");
    store.Next[key] = 1;
    store.FailAt = store.Calls + 2;
    Require(!Ok(Pay("sign", single, [coin, second], store, Draft(single, [coin, second]))) && store.Next[key] == 3,
        "A failure after the second commit burns both reservations.");
    store.FailAt = 0;
    Check(single, [coin, second], [596, 612]);
    Require(store.Next[key] == 5, "The same address cannot re-use a leaf across inputs.");
    Check(all, [coin], [548]);
    var funding = network.CreateTransaction();
    funding.Version = 2;
    funding.Inputs.Add(new OutPoint(uint256.Parse(new string('1', 64)), 1));
    funding.Outputs.Add(Money.Satoshis(120_000), keys.Output(0, 0).ScriptPubKey);
    var browserCoin = new Funding(funding.GetHash().ToString(), 0, 120_000, 0, 0, funding.ToHex());
    changeIndex = 0;
    using var fixture = typeof(Funding).Assembly.GetManifestResourceStream("Canopy.Compact.json")!;
    using var compact = JsonDocument.Parse(fixture);
    var request = compact.RootElement.GetProperty("request");
    var review = WalletApi.OfflinePayment(keys, request);
    Require(review.Psbt == Draft(all, [browserCoin]) && review.Fee == 978 && review.Vsize == 489,
        "The desktop signer must accept the browser's exact request.");
    var imported = Pay("importPsbt", all, [browserCoin], psbt: compact.RootElement.GetProperty("psbt").GetString());
    Require(Ok(imported) && imported.GetProperty("vsize").GetInt32() == 372,
        "The browser must accept the recorded signed payment.");
    Check(all, [browserCoin], [564]);
    changeIndex = 1;
    Require(store.Next.Count == 2, "The combined path has independent signing state.");
    Require(Ok(Call(new { op = "lock" })) && Ok(Call(new { op = "restore", words })),
        "Reopen the signer without any counters in the recovery material.");
    Require(!Ok(Pay("sign", single, [coin])), "Restoring from words cannot recreate protected state.");
    Check(single, [coin], [628]);
    store.Next[key] = 30;
    Check(single, [coin, second], [1031, 1031]);
    Require(store.Next[key] == 32 && !Ok(Pay("sign", single, [coin], store, approved)), "Exhaustion blocks compact signing.");
    int calls = store.Calls;
    var fallback = Pay("sign", single, [coin], store, stateful: false);
    Require(Ok(fallback) && store.Calls == calls &&
        fallback.GetProperty("vsize").GetInt32() == 1600, "A fresh stateless review still works after exhaustion.");

    var proposal = PSBT.Parse(draft.GetProperty("psbt").GetString()!, network);
    var input = proposal.Inputs[0];
    using var privateKey = keys.Shrincs(0, 0);
    var path = input.GetHashcoverPaths().Single();
    input.SignHashcover(path, privateKey);
    Require(!Ok(Pay("importPsbt", single, [coin], psbt: proposal.ToBase64())),
        "A full-size signature cannot silently replace a compact one.");
    Console.WriteLine("Passed compact state, interrupted allocations, lock, restore, exhaustion and fallback.");

    string Draft(string mode, Funding[] coins) => Pay("exportPsbt", mode, coins).GetProperty("psbt").GetString()!;

    JsonElement Check(string mode, Funding[] coins, int[] sizes)
    {
        var reviewed = Pay("quote", mode, coins);
        string unsigned = Draft(mode, coins);
        var signed = Pay("sign", mode, coins, store, unsigned);
        Require(Ok(signed), "The protected test signer should return a compact " + mode + " signature.");
        string hex = signed.GetProperty("hex").GetString()!;
        string psbt = signed.GetProperty("psbt").GetString()!;
        var tx = Transaction.Parse(hex, network);
        int vsize = tx.GetVirtualSize();
        int maxVsize = reviewed.GetProperty("vsize").GetInt32();
        var prevouts = tx.Inputs.Select(input =>
            Transaction.Parse(coins.Single(c => c.txid == input.PrevOut.Hash.ToString()).raw!, network)
                .Outputs[input.PrevOut.N]).ToArray();
        Require(tx.Inputs.Select(item => item.WitScript.GetUnsafePush(0).Length).SequenceEqual(sizes) &&
            tx.Outputs.Count == 2 && vsize <= maxVsize && VerifyInputs(tx, prevouts), "Verify compact sizes and inputs.");
        Require(signed.GetProperty("vsize").GetInt32() == vsize &&
            signed.GetProperty("weight").GetInt32() == WalletInspection.TransactionWeight(tx) &&
            signed.GetProperty("fee").GetInt64() == maxVsize * 2, "Check actual weight and the approved fee.");
        int calls = store.Calls;
        var imported = Pay("importPsbt", mode, coins, store, psbt);
        Require(Ok(imported) && imported.GetProperty("hex").GetString() == hex &&
            imported.GetProperty("vsize").GetInt32() == vsize && calls == store.Calls, "Import without allocating again.");
        Require(!Ok(Pay("importPsbt", mode, coins, psbt: psbt, amount: 25_001)), "Reject a changed compact payment.");
        var altered = PSBT.Parse(psbt, network);
        var witness = altered.Inputs[0].FinalScriptWitness!;
        var stack = Enumerable.Range(0, witness.PushCount).Select(j => witness.GetUnsafePush(j).ToArray()).ToArray();
        stack[0] = [.. stack[0], 1];
        altered.Inputs[0].FinalScriptWitness = new WitScript(stack);
        Require(!Ok(Pay("importPsbt", mode, coins, psbt: altered.ToBase64())), "Reject an explicit sighash.");
        Console.WriteLine($"Compact {mode}, {coins.Length} inputs, {vsize} vB, {maxVsize * 2} sats.");
        vectors.Add(new
        {
            mode, hex, vsize, maxVsize, psbt, unsigned, address, coins, changeIndex,
            inputs = coins.Select(c => new { c.branch, c.index }),
            prevouts = prevouts.Select(output => Convert.ToHexStringLower(output.ToBytes()))
        });
        return signed;
    }
}

static void VerifyPaths(string words, string address, List<object> vectors)
{
    const string combined = "schnorr-p521-shrincs";
    const long amount = 25_000;
    var network = Bitcoin.Instance.Shrincsnet;
    void Reopen() => Require(Ok(Call(new { op = "restore", words, profile = SignetKeys.Profile })), "Open the Hashstone wallet.");
    Reopen();

    var tree = Call(new { op = "tree", branch = 0, index = 0 });
    string receive = tree.GetProperty("address").GetString()!;
    var leaves = tree.GetProperty("leaves").EnumerateArray().ToArray();
    string[] scripts = leaves.Select(leaf => leaf.GetProperty("script").GetString()!).ToArray();
    string[] hashes = leaves.Select(leaf => leaf.GetProperty("hash").GetString()!).ToArray();
    Require(leaves.Select(leaf => leaf.GetProperty("name").GetString())
            .SequenceEqual(["Schnorr", "P-521", "SHRINCS", "Schnorr + P-521 + SHRINCS"]) &&
        scripts.Select(script => script.Length / 2).SequenceEqual([34, 68, 50, 152]) &&
        leaves[1].GetProperty("opcodes").EnumerateArray().Select(op => op.GetProperty("name").GetString())
            .SequenceEqual(["OP_PUSHBYTES_66", "OP_CHECKSIG"]) &&
        leaves[3].GetProperty("opcodes").EnumerateArray().Select(op => op.GetProperty("name").GetString())
            .SequenceEqual(["OP_PUSHBYTES_32", "OP_CHECKSIGVERIFY", "OP_PUSHBYTES_66", "OP_CHECKSIGVERIFY",
                "OP_PUSHBYTES_48", "OP_CHECKSIG"]),
        "Canopy commits to one leaf per algorithm and one leaf that needs all three.");
    Require(leaves[3].GetProperty("opcodes").EnumerateArray().Where(op => op.TryGetProperty("role", out _))
            .Select(op => op.GetProperty("role").GetString())
            .SequenceEqual(["Schnorr public key", "P-521 public key", "SHRINCS public key"]),
        "The tree inspection names every key in the combined leaf.");

    string[] single = [scripts[0][2..66], scripts[1][2..134], scripts[2][2..98]];
    string[] separate = [scripts[3][2..66], scripts[3][70..202], scripts[3][206..302]];
    Require(single.Concat(separate).Distinct().Count() == 6,
        "The combined leaf has its own three keys, so spending it reveals none of the single-key leaves.");

    static P2MRSpendInfo Node(string hash) => P2MRSpendInfo.FromHiddenNode(new uint256(Convert.FromHexString(hash)));
    var expectedRoot = P2MRSpendInfo.Combine(
        P2MRSpendInfo.Combine(Node(hashes[0]), Node(hashes[1])),
        P2MRSpendInfo.Combine(Node(hashes[2]), Node(hashes[3]))).MerkleRoot;
    Require(Convert.ToHexStringLower(expectedRoot.ToBytes()) == tree.GetProperty("root").GetString() &&
        leaves.All(leaf => P2MRControlBlock.Parse(Convert.FromHexString(leaf.GetProperty("control").GetString()!))
            .VerifyCommitment(new TapScript(Script.FromHex(leaf.GetProperty("script").GetString()!), TapLeafVersion.C2), expectedRoot)),
        "Every leaf proves membership in the same balanced tree.");

    var derivation = tree.GetProperty("derivation");
    var combinedPaths = derivation.GetProperty("combined");
    Require(derivation.GetProperty("schnorrPath").GetString() == "m/1212433201'/1'/0'/1858'/0/0" &&
        derivation.GetProperty("p521Path").GetString() == "m/1212433201'/1'/4'/1858'/0/0" &&
        derivation.GetProperty("shrincsPath").GetString() == "m/360'/1'/1858'/0'/0'" &&
        combinedPaths.GetProperty("schnorrPath").GetString() == "m/1212433201'/1'/0'/1859'/0/0" &&
        combinedPaths.GetProperty("p521Path").GetString() == "m/1212433201'/1'/4'/1859'/0/0" &&
        combinedPaths.GetProperty("shrincsPath").GetString() == "m/360'/1'/1859'/0'/0'",
        "The inspector reports both sets of derivation paths.");
    string descriptor = Call(new { op = "watch", addresses = new[] { new { branch = 0, index = 0 } } })
        .GetProperty("descriptors")[0].GetProperty("descriptor").GetString()!;
    Require(descriptor.StartsWith($"mr({{{{hidden({hashes[0]}),hidden({hashes[1]})}},{{hidden({hashes[2]}),hidden({hashes[3]})}}}})#",
            StringComparison.Ordinal) &&
        HashcoverDescriptor.Parse(descriptor, network).Derive().GetAddress(network).ToString() == receive,
        "The watch-only export follows the address without publishing any of its keys.");

    var funding = network.CreateTransaction();
    funding.Inputs.Add(new OutPoint(uint256.One, 56));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(receive));
    Funding[] coins = [new(funding.GetHash().ToString(), 0, 55_000, 0, 0, funding.ToHex())];
    var changeScript = WalletApi.Destination(Call(new { op = "addresses", branch = 1, start = 1, count = 1 })
        .GetProperty("addresses")[0].GetString()!);
    Require(!Ok(Payment("quote", address, amount, "p521-shrincs", coins)) &&
        !Ok(Payment("quote", address, amount, "schnorr-shrincs", coins)),
        "Canopy has no two-of-three leaf.");

    using var keys = new SignetKeys(new Mnemonic(words, Wordlist.English));
    foreach (var (mode, leaf, signers, sizes, expectedWeight) in new (string, string, string[], int[], int)[]
    {
        ("schnorr", "Schnorr", ["Schnorr"], [64, 34, 65], 669),
        ("p521", "P-521", ["P-521"], [132, 68, 65], 771),
        ("shrincs", "SHRINCS", ["SHRINCS"], [5777, 50, 65], 6_400),
        (combined, "Schnorr + P-521 + SHRINCS", ["SHRINCS", "P-521", "Schnorr"], [5777, 132, 64, 152, 65], 6_700)
    })
    {
        bool isCombined = mode == combined;
        var draft = Payment("exportPsbt", address, amount, mode, coins);
        var signed = Payment("sign", address, amount, mode, coins);
        Require(Ok(draft) && Ok(signed) && signed.GetProperty("weight").GetInt32() == expectedWeight &&
            draft.GetProperty("weight").GetInt32() == expectedWeight &&
            signed.GetProperty("inputSpending")[0].GetProperty("pathName").GetString() == leaf,
            $"Export and sign the {mode} path at its exact weight.");
        var transaction = Transaction.Parse(signed.GetProperty("hex").GetString()!, network);
        TxOut[] prevouts = [funding.Outputs[0]];
        byte[][] witness = Pushes(transaction.Inputs[0].WitScript);
        Require(witness.Select(push => push.Length).SequenceEqual(sizes) &&
            VerifyInputs(transaction, prevouts, WalletApi.ValidationFlags) &&
            transaction.Outputs[1].ScriptPubKey == changeScript,
            $"The interpreter accepts the {mode} witness and change stays on the same wallet.");

        string[] revealed = isCombined ? separate : [single[Array.IndexOf(["schnorr", "p521", "shrincs"], mode)]];
        Require(single.Concat(separate).All(key => transaction.ToHex().Contains(key) == revealed.Contains(key)),
            $"The {mode} spend publishes only the keys in its own leaf.");

        var inspected = Call(new { op = "inspect", hex = transaction.ToHex(), prevoutScripts = new[] { prevouts[0].ScriptPubKey.ToHex() } })
            .GetProperty("inputDetails")[0];
        Require(inspected.GetProperty("leaf").GetProperty("name").GetString() == leaf &&
            inspected.GetProperty("witnessRoles").EnumerateArray().Select(role => role.GetString())
                .SequenceEqual([.. signers.Select(signer => signer + " signature"), "Tapscript", "Control block"]),
            $"Transaction inspection labels the {mode} witness.");

        string signedBase64 = signed.GetProperty("psbt").GetString()!;
        Require(Import(signedBase64) is { } imported && Ok(imported) && imported.GetProperty("hex").GetString() == transaction.ToHex(),
            $"Import the finalized {mode} PSBT.");
        for (int i = 0; i < signers.Length; i++)
        {
            RejectWitness(pushes => { pushes[i][1] ^= 1; return pushes; });
            RejectWitness(pushes => [.. pushes[..i], .. pushes[(i + 1)..]]);
            if (i != 0)
                RejectWitness(pushes => { (pushes[i - 1], pushes[i]) = (pushes[i], pushes[i - 1]); return pushes; });
        }

        string draftBase64 = draft.GetProperty("psbt").GetString()!;
        var partials = signers.Select(signer => SignAlone(signer, isCombined)).ToArray();
        Require(Ok(Import(Combine(partials))), $"Combine one PSBT from each {mode} signer.");
        for (int i = 0; i < signers.Length; i++)
        {
            Require(!Ok(Import(Combine([.. partials[..i], .. partials[(i + 1)..]]))),
                $"The {mode} path needs its {signers[i]} signature.");
            var otherKeySet = partials.ToArray();
            otherKeySet[i] = SignAlone(signers[i], !isCombined);
            Require(!Ok(Import(Combine(otherKeySet))),
                $"The other {signers[i]} key cannot sign the {mode} path.");
        }
        if (isCombined)
        {
            var otherLeaf = PSBT.Parse(draftBase64, network);
            var input = otherLeaf.Inputs[0];
            var path = keys.Output(0, 0).GetSpendPath(WalletLeafPolicy.Resolve("schnorr"));
            using var schnorr = keys.Schnorr(0, 0);
            input.AddHashcoverPath(path);
            byte[] signature = input.SignHashcover(path, schnorr).ToBytes();
            Require(!Ok(Import(otherLeaf.ToBase64())), "Reject a partial signature for a leaf outside the review.");
            input.FinalizeHashcover(path, [signature], WalletApi.ValidationFlags);
            Require(VerifyInputs(otherLeaf.ExtractTransaction(), prevouts, WalletApi.ValidationFlags) &&
                !Ok(Import(otherLeaf.ToBase64())),
                "A single-key witness is valid on chain and still cannot replace the reviewed all-three path.");
        }
        Console.WriteLine($"Canopy {mode}: one input, {expectedWeight} WU, {transaction.GetVirtualSize()} vB.");
        vectors.Add(new
        {
            mode, hex = transaction.ToHex(), vsize = transaction.GetVirtualSize(),
            inputs = new[] { new { branch = 0, index = 0 } },
            prevouts = prevouts.Select(output => Convert.ToHexStringLower(output.ToBytes())).ToArray()
        });

        JsonElement Import(string psbt) => Payment("importPsbt", address, amount, mode, coins, psbt);

        void RejectWitness(Func<byte[][], byte[][]> mutate)
        {
            var corrupted = PSBT.Parse(signedBase64, network);
            corrupted.Inputs[0].FinalScriptWitness = new WitScript(mutate(Pushes(corrupted.Inputs[0].FinalScriptWitness!)));
            Require(!VerifyInputs(corrupted.ExtractTransaction(), prevouts, WalletApi.ValidationFlags) &&
                !Ok(Import(corrupted.ToBase64())), $"Reject a corrupt, missing or reordered signature in the {mode} witness.");
        }

        PSBT SignAlone(string signer, bool separateKeys)
        {
            var psbt = PSBT.Parse(draftBase64, network);
            var path = psbt.Inputs[0].GetHashcoverPaths().Single();
            using var schnorr = keys.Schnorr(0, 0, separateKeys);
            using var p521 = keys.P521(0, 0, separateKeys);
            using var shrincs = keys.Shrincs(0, 0, separateKeys);
            _ = signer switch
            {
                "Schnorr" => psbt.Inputs[0].SignHashcover(path, schnorr).ToBytes(),
                "P-521" => psbt.Inputs[0].SignHashcover(path, p521).ToBytes(),
                _ => psbt.Inputs[0].SignHashcover(path, shrincs).ToBytes()
            };
            return psbt;
        }

        string Combine(PSBT[] parts) => parts.Aggregate(PSBT.Parse(draftBase64, network),
            (total, part) => total.CombineHashcover(part, WalletApi.ValidationFlags)).ToBase64();
    }

    JsonElement Batch(string? cache = null) => Call(new { op = "addresses", branch = 0, start = 0, count = 2, cache });
    string[] expected = Batch().GetProperty("addresses").EnumerateArray().Select(item => item.GetString()!).ToArray();
    string cache = Batch().GetProperty("cache").GetString()!;
    const int entrySize = 2 * (ShrincsPublicKey.Size + P521PublicKey.Size);
    Require(Convert.FromBase64String(cache).Length == 2 * entrySize + 32, "Canopy caches both key sets for each address.");
    foreach (int offset in new[] { -1, 0, ShrincsPublicKey.Size, entrySize / 2, entrySize / 2 + ShrincsPublicKey.Size, entrySize })
    {
        byte[] bytes = Convert.FromBase64String(cache);
        if (offset >= 0)
            bytes[offset] ^= 1;
        Reopen();
        var result = Batch(Convert.ToBase64String(bytes));
        Require(result.GetProperty("addresses").EnumerateArray().Select(item => item.GetString()).SequenceEqual(expected) &&
            result.GetProperty("cache").GetString() == cache, "An altered cache entry is discarded and derived again.");
        using var reopened = new SignetKeys(new Mnemonic(words, Wordlist.English));
        reopened.ImportAddressCache(0, 0, 2, Convert.ToBase64String(bytes));
        Require(reopened.ExportAddressCache(0, 0, 2) == (offset < 0 ? cache : null),
            "Only an unaltered cache entry replaces key derivation.");
    }

    static byte[][] Pushes(WitScript script) =>
        Enumerable.Range(0, script.PushCount).Select(index => script.GetUnsafePush(index).ToArray()).ToArray();
}

static string[] Addresses(int branch, int start, int count) =>
    Call(new { op = "addresses", branch, start, count }).GetProperty("addresses").EnumerateArray().Select(a => a.GetString()!).ToArray();
static JsonElement Payment(string op, string address, long amount, string mode, Funding[] coins, string? psbt = null,
    bool exactInputs = false) =>
    Call(new { op, address, amount, mode, coins, psbt, exactInputs, rate = 2, changeIndex = 1 });
static bool VerifyInputs(Transaction transaction, TxOut[] prevouts,
    ScriptVerify flags = WalletApi.ValidationFlags)
{
    var validator = transaction.CreateValidator(prevouts);
    validator.ScriptVerify = flags;
    return validator.ValidateInputs().All(result => result.Error is null);
}
static void Require(bool expected, string message)
{
    if (!expected)
        throw new InvalidOperationException(message);
}

internal sealed record Funding(string txid, uint vout, long value, uint branch, uint index, string? raw);

internal sealed class TestAllocator : IShrincsState
{
    internal Dictionary<ShrincsPublicKey, int> Next { get; } = new();
    internal int Calls { get; private set; }
    internal int FailAt { get; set; }

    public int? ReserveLeaf(ShrincsPublicKey publicKey, int leafCount)
    {
        Calls++;
        int next = Next.GetValueOrDefault(publicKey);
        if (next >= leafCount) return null;
        Next[publicKey] = next + 1;
        if (Calls == FailAt) throw new IOException("Test interruption after the durable write.");
        return next;
    }
}
