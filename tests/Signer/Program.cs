using System.Text.Json;
using NBitcoin;
using NBitcoin.Crypto;
using Wallet.Wasm;

const string Words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
Require(!Ok(Call(new { op = "restore", words = new Mnemonic(Wordlist.English, new byte[32]).ToString() })),
    "Reject a valid mnemonic with a word count other than 12.");
var restore = Call(new { op = "restore", words = Words });
Require(Ok(restore), "Public seed should restore.");
string id = restore.GetProperty("id").GetString()!;
Require(id == "3fee447ea6b659223962deecfa78389e" && !restore.TryGetProperty("words", out _),
    "Restore exposes only the deterministic wallet ID.");
Require(restore.GetProperty("profile").GetString() == "v1", "An unversioned restore opens the original profile.");
VerifyRecoveryProfile(Words, "v1");
string[] receive = Addresses(0, 10, 2);
string[] change = Addresses(1, 0, 2);
Require(receive[0] == "tb1zfq503eduzpnuzw3d4sqj8wagfaxq22hju9gxlssp6za4ej7z7q7qupy0yc",
    "The expected receive address is stable.");
Require(receive.Concat(change).All(a => a.StartsWith("tb1z")) && receive.Concat(change).Distinct().Count() == 4,
    "Receive and change addresses must be distinct witness v2.");

var network = Bitcoin.Instance.Shrincsnet;
var watched = Call(new { op = "watch" });
var receiveWatch = HashcoverDescriptor.Parse(watched.GetProperty("receiveDescriptor").GetString()!, network);
var changeWatch = HashcoverDescriptor.Parse(watched.GetProperty("changeDescriptor").GetString()!, network);
Require(receiveWatch.Derive(10).GetAddress(network).ToString() == receive[0] &&
    receiveWatch.Derive(11).GetAddress(network).ToString() == receive[1] &&
    changeWatch.Derive(0).GetAddress(network).ToString() == change[0] &&
    changeWatch.Derive(1).GetAddress(network).ToString() == change[1],
    "Public descriptors reconstruct identical addresses.");
Require(WalletApi.Destination(receive[0]).Equals(receiveWatch.Derive(10).ScriptPubKey),
    "P2MR payment address parses through the native address API.");

var tree = Call(new { op = "tree", branch = 0, index = 10 });
var displayedLeaves = tree.GetProperty("leaves").EnumerateArray().ToArray();
Require(tree.GetProperty("address").GetString() == receive[0] &&
    ("5220" + tree.GetProperty("root").GetString()) == tree.GetProperty("scriptPubKey").GetString() &&
    displayedLeaves.Length == 2 && displayedLeaves[1].GetProperty("opcodes").EnumerateArray().Last()
        .GetProperty("name").GetString() == "OP_CHECKSHRINCS", "The tree inspector exposes the committed script and opcodes.");
foreach (var displayed in displayedLeaves)
{
    var leaf = new TapScript(Script.FromHex(displayed.GetProperty("script").GetString()!),
        (TapLeafVersion)displayed.GetProperty("version").GetInt32());
    var proof = P2MRControlBlock.Parse(Convert.FromHexString(displayed.GetProperty("control").GetString()!));
    Require(proof.VerifyCommitment(leaf, new uint256(Convert.FromHexString(tree.GetProperty("root").GetString()!))),
        "Every displayed leaf proof commits to the displayed root.");
}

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
var a = new Funding(txid, 0, 55_000, 0, 10, raw);
var b = new Funding(txid, 1, 45_000, 0, 11, raw);
var c = new Funding(txidB, 0, 55_000, 1, 0, rawB);
var vectors = new List<object>();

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
        input.WitScript.GetUnsafePush(0).Length == sigsize && input.WitScript.GetUnsafePush(2).Length == 33),
        "Both leaves must use valid witness lengths.");
    Require(parsed.GetHash().ToString() == signed.GetProperty("txid").GetString() &&
        parsed.Outputs[0].Value.Satoshi == 115_000 && parsed.Outputs[1].ScriptPubKey == WalletApi.Destination(change[1]) &&
        155_000 - parsed.TotalOut.Satoshi == vsize * 2, "Check outputs, serialized txid and exact fee.");
    var prevoutObjects = parsed.Inputs.Select(input =>
        (input.PrevOut.Hash == tx.GetHash() ? tx : txB).Outputs[input.PrevOut.N]).ToArray();
    Require(VerifyInputs(parsed, prevoutObjects), "All inputs pass the native Hashcover interpreter.");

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
    vectors.Add(new { mode, transaction = parsed.ToHex(), prevouts });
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
Require(Ok(Call(new { op = "restore", words = Words })) && Addresses(0, 10, 2).SequenceEqual(receive),
    "Recover exactly the same addresses.");

Console.WriteLine($"Public BIP39 fixture ID {id}. First tested receive {receive[0]}.");
Console.WriteLine("Passed derivation, quotes, verified multi-input signing in both modes, send max, mutations and recovery.");
var perAddress = VerifyPerAddressWallet(Words, id, address, a);
if (args.Length != 0)
{
    Require(Ok(Call(new { op = "restore", words = Words, profile = "v1" })), "Restore v1 after the v2 tests.");
    File.WriteAllText(args.Single(), JsonSerializer.Serialize(new
    {
        words = Words, id, firstReceive = Addresses(0, 0, 1)[0], receive, change, address, coins = new[] { a, b, c },
        vectors, perAddress
    }));
}

static JsonElement Call(object request)
{
    using var document = JsonDocument.Parse(WalletApi.Invoke(JsonSerializer.Serialize(request)));
    return document.RootElement.Clone();
}

static bool Ok(JsonElement result) => result.GetProperty("ok").GetBoolean();

static JsonElement[] VerifyRecoveryProfile(string words, string profile)
{
    using var stream = typeof(Funding).Assembly.GetManifestResourceStream($"Canopy.Recovery.{profile}.json")!;
    using var vectors = JsonDocument.Parse(stream);
    JsonElement fixture = vectors.RootElement;
    Require(fixture.GetProperty("mnemonic").GetString() == words, "The recovery vectors use the public BIP39 fixture.");
    var outputs = fixture.GetProperty("outputs").EnumerateArray().ToArray();
    foreach (var output in outputs)
    {
        int branch = output.GetProperty("branch").GetInt32();
        int index = output.GetProperty("index").GetInt32();
        var tree = Call(new { op = "tree", branch, index });
        var derivation = tree.GetProperty("derivation");
        var leaves = tree.GetProperty("leaves");
        Check(derivation, "profile", fixture, "profile");
        Check(derivation, "schnorrPath", output, "schnorrPath");
        Check(derivation, "shrincsPath", output, "shrincsPath");
        Check(tree, "address", output, "address");
        Check(tree, "root", output, "root");
        Check(leaves[0], "script", output, "schnorrScript");
        Check(leaves[1], "script", output, "shrincsScript");
    }
    Console.WriteLine($"Canopy {profile} recovery vectors match both paths, leaf scripts, roots and addresses.");
    return outputs.Select(output => output.Clone()).ToArray();

    static void Check(JsonElement actual, string field, JsonElement expected, string vectorField) =>
        Require(actual.GetProperty(field).GetString() == expected.GetProperty(vectorField).GetString(),
            $"The recovery profile changed {vectorField}.");
}

static object VerifyPerAddressWallet(string words, string legacyId, string address, Funding legacyCoin)
{
    const string profile = "v2";
    Require(Call(new { op = "create" }).GetProperty("profile").GetString() == "v1",
        "An unversioned create request from an older client uses its original profile.");
    var created = Call(new { op = "create", profile });
    string generated = created.GetProperty("words").GetString()!;
    Require(created.GetProperty("profile").GetString() == profile &&
        new Mnemonic(generated, Wordlist.English) is { IsValidChecksum: true, Words.Length: 12 },
        "New wallets use Canopy v2 and 12 BIP39 words.");
    Require(Call(new { op = "restore", words = generated, profile }).GetProperty("id").GetString() ==
        created.GetProperty("id").GetString(), "Recover a freshly created wallet in the selected profile.");

    var opened = Call(new { op = "restore", words, profile });
    string id = opened.GetProperty("id").GetString()!;
    Require(id != legacyId && opened.GetProperty("profile").GetString() == profile &&
        !opened.TryGetProperty("words", out _), "The two profiles have distinct wallet IDs.");
    Require(!Ok(Call(new { op = "restore", words, profile = "v3" })) &&
        !Ok(Call(new { op = "restore", words, profile = 2 })),
        "Reject unknown or malformed recovery profiles.");
    var outputs = VerifyRecoveryProfile(words, profile);
    string[] AddressList(uint branch) => outputs.Where(row => row.GetProperty("branch").GetUInt32() == branch)
        .Select(row => row.GetProperty("address").GetString()!).ToArray();
    var receiveWithFirst = AddressList(0);
    string firstReceive = receiveWithFirst[0];
    string[] receive = receiveWithFirst[1..];
    string[] change = AddressList(1);
    Require(outputs.Select(row => row.GetProperty("shrincsScript").GetString()!).Distinct().Count() == outputs.Length &&
        outputs.All(row => row.GetProperty("shrincsScript").GetString() is { Length: 100 } script &&
            script.StartsWith("30") && script.EndsWith("d2")),
        "Each index has a different SHRINCS key and the 50-byte leaf has no tag.");
    Require(Addresses(0, 0, 1)[0] == firstReceive && Addresses(0, 10, 2).SequenceEqual(receive) &&
        Addresses(1, 0, 2).SequenceEqual(change), "Address batches follow both HD paths.");
    Require(!Ok(Call(new { op = "addresses", branch = 0, start = SignetKeys.MaxIndex, count = 2 })) &&
        !Ok(Call(new { op = "tree", branch = 2, index = 0 })), "Reject invalid address coordinates.");
    CheckAddressCache(words, profile, firstReceive, change[0]);

    var network = Bitcoin.Instance.Shrincsnet;
    var watch = Call(new { op = "watch", receiveCount = 1, changeCount = 2 });
    CheckDescriptors("receiveDescriptor", [firstReceive]);
    CheckDescriptors("changeDescriptor", change);
    Require(!Ok(Call(new { op = "watch", receiveCount = 0 })) && !Ok(Call(new { op = "watch", changeCount = 501 })),
        "Reject invalid v2 watch ranges.");
    void CheckDescriptors(string property, string[] addresses)
    {
        string[] descriptors = watch.GetProperty(property).GetString()!.Split('\n');
        Require(descriptors.Length == addresses.Length, "Watch export covers the requested range.");
        for (int i = 0; i < descriptors.Length; i++)
        {
            var descriptor = HashcoverDescriptor.Parse(descriptors[i], network);
            Require(!descriptor.IsRanged && descriptor.Derive().GetAddress(network).ToString() == addresses[i],
                "The fixed watch descriptor reproduces the indexed wallet address.");
        }
    }

    var funding = network.CreateTransaction();
    funding.Inputs.Add(new OutPoint(uint256.One, 52));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(receive[0]));
    funding.Outputs.Add(Money.Satoshis(45_000), WalletApi.Destination(receive[1]));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(change[0]));
    string txid = funding.GetHash().ToString();
    string raw = funding.ToHex();
    Funding[] coins = [new(txid, 0, 55_000, 0, 10, raw), new(txid, 1, 45_000, 0, 11, raw), new(txid, 2, 55_000, 1, 0, raw)];
    var vectors = new List<object>();
    Require(!Ok(Payment("sign", address, 25_000, "shrincs", [legacyCoin])),
        "Reject funding outputs from the other recovery profile.");

    using var keys = new SignetKeys(new Mnemonic(words, Wordlist.English), profile);
    foreach (string mode in new[] { "schnorr", "shrincs" })
    {
        bool pq = mode == "shrincs";
        var quote = Payment("quote", address, 115_000, mode, coins.Select(coin => coin with { raw = null }).ToArray());
        var draft = Payment("exportPsbt", address, 115_000, mode, coins);
        var signed = Payment("sign", address, 115_000, mode, coins);
        Require(Ok(quote) && Ok(draft) && Ok(signed), $"Quote, export, and sign with three v2 {mode} keys.");
        foreach (string field in new[] { "amount", "fee", "total", "change", "vsize", "inputs", "selected" })
            Require(quote.GetProperty(field).GetRawText() == signed.GetProperty(field).GetRawText() &&
                draft.GetProperty(field).GetRawText() == signed.GetProperty(field).GetRawText(),
                $"The v2 {mode} quote and PSBT must match the signed transaction.");
        var tx = Transaction.Parse(signed.GetProperty("hex").GetString()!, network);
        var prevouts = tx.Inputs.Select(input => funding.Outputs[input.PrevOut.N]).ToArray();
        int vsize = tx.GetVirtualSize();
        int signatureSize = pq ? ShrincsPublicKey.StatelessSignatureSize : 64;
        int scriptSize = pq ? 50 : 34;
        Require(prevouts.Length == 3 && VerifyInputs(tx, prevouts) && tx.Inputs.All(input =>
            input.WitScript.PushCount == 3 && input.WitScript.GetUnsafePush(0).Length == signatureSize &&
            input.WitScript.GetUnsafePush(1).Length == scriptSize && input.WitScript.GetUnsafePush(2).Length == 33),
            "The interpreter accepts each signature and exact witness shape for the selected address.");
        Require(tx.Outputs[1].ScriptPubKey == WalletApi.Destination(change[1]) &&
            155_000 - tx.TotalOut.Satoshi == vsize * 2 && signed.GetProperty("vsize").GetInt32() == vsize,
            "Check exact fees and the per-address change script.");
        var unsigned = PSBT.Parse(draft.GetProperty("psbt").GetString()!, network);
        foreach (var input in unsigned.Inputs)
        {
            var coin = coins.Single(coin => coin.vout == input.PrevOut.N);
            var path = input.GetHashcoverPaths().Single();
            if (pq)
            {
                using var key = keys.Shrincs(coin.branch, coin.index);
                input.SignHashcover(path, key);
            }
            else
            {
                using var key = keys.Schnorr(coin.branch, coin.index);
                input.SignHashcover(path, key);
            }
        }
        Require(Ok(Payment("importPsbt", address, 115_000, mode, coins, unsigned.ToBase64())),
            "Accept partial signatures from the distinct address keys.");
        var imported = Payment("importPsbt", address, 115_000, mode, coins, signed.GetProperty("psbt").GetString());
        Require(Ok(imported) && imported.GetProperty("hex").GetString() == tx.ToHex(),
            "Accept the finalized v2 PSBT for the same payment.");
        Require(!Ok(Payment("sign", address, 115_000, mode, [coins[0] with { index = 11 }, coins[1], coins[2]])),
            "Reject a neighboring address index even on the same branch.");
        Console.WriteLine($"Canopy v2 {mode}: three inputs, {vsize} vB, {vsize * 2} sats fee.");
        vectors.Add(new
        {
            mode, transaction = tx.ToHex(),
            prevouts = prevouts.Select(output => Convert.ToHexStringLower(output.ToBytes())).ToArray()
        });
    }

    Call(new { op = "lock" });
    Require(Call(new { op = "restore", words, profile }).GetProperty("id").GetString() == id &&
        Addresses(0, 10, 2).SequenceEqual(receive) && Addresses(1, 0, 2).SequenceEqual(change),
        "A seed and its selected profile restore identical per-address receive and change keys.");
    return new { id, firstReceive, receive, change, coins, vectors };
}

static void CheckAddressCache(string words, string profile, string receive, string change)
{
    var original = Call(new { op = "addresses", branch = 0, start = 0, count = 1 });
    string cache = original.GetProperty("cache").GetString()!;
    byte[] altered = Convert.FromBase64String(cache);
    altered[0] ^= 1;
    foreach (var (branch, supplied, expected) in new[]
    {
        (0, cache, receive),
        (0, Convert.ToBase64String(altered), receive),
        (1, cache, change)
    })
    {
        Call(new { op = "lock" });
        Require(Ok(Call(new { op = "restore", words, profile })), "Reopen before importing the public cache.");
        var result = Call(new { op = "addresses", branch, start = 0, count = 1, cache = supplied });
        Require(result.GetProperty("addresses")[0].GetString() == expected,
            "The public cache cannot substitute a tampered or differently scoped key.");
        string authenticated = result.GetProperty("cache").GetString()!;
        Require((authenticated == cache) == (branch == 0), "Cache authentication binds the branch.");
    }
}

static string[] Addresses(int branch, int start, int count) =>
    Call(new { op = "addresses", branch, start, count }).GetProperty("addresses").EnumerateArray().Select(a => a.GetString()!).ToArray();
static JsonElement Payment(string op, string address, long amount, string mode, Funding[] coins, string? psbt = null,
    bool exactInputs = false) => Call(new { op, address, amount, mode, coins, psbt, exactInputs, rate = 2, changeIndex = 1 });
static bool VerifyInputs(Transaction transaction, TxOut[] prevouts)
{
    var validator = transaction.CreateValidator(prevouts);
    validator.ScriptVerify = WalletApi.ValidationFlags;
    return validator.ValidateInputs().All(result => result.Error is null);
}
static void Require(bool expected, string message)
{
    if (!expected)
        throw new InvalidOperationException(message);
}

internal sealed record Funding(string txid, uint vout, long value, uint branch, uint index, string? raw);
