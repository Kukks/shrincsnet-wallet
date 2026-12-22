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
Require(!Ok(Payment("quote", address, 25_000, "hybrid", [a])), "Canopy v1 cannot quote a hybrid spend.");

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
var hybrid = VerifyHybridWallet(Words, id, address, a);
var hashstone = VerifyHashstoneWallet(Words, id, address, a);
var registry = VerifyRegistryWallet(Words, address, a);
if (args.Length != 0)
{
    Require(Ok(Call(new { op = "restore", words = Words, profile = "v1" })), "Restore v1 for the independent vectors.");
    File.WriteAllText(args.Single(), JsonSerializer.Serialize(new
    {
        words = Words, id, firstReceive = Addresses(0, 0, 1)[0], receive, change, address, coins = new[] { a, b, c },
        vectors, perAddress, hybrid, hashstone, registry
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
        if (profile == "v3")
            Check(derivation, "hybridSchnorrPath", output, "hybridSchnorrPath");
        else
            Require(!derivation.TryGetProperty("hybridSchnorrPath", out _), "Legacy profiles expose only their two paths.");
        if (profile == "v4")
            Check(derivation, "p521Path", output, "p521Path");
        else
            Require(!derivation.TryGetProperty("p521Path", out _), "Only Canopy v4 exposes the P-521 path.");
        Check(tree, "address", output, "address");
        Check(tree, "root", output, "root");
        Check(leaves[0], "script", output, "schnorrScript");
        Check(leaves[1], "script", output, "shrincsScript");
    }
    Console.WriteLine($"Canopy {profile} recovery vectors match all paths, leaf scripts, roots and addresses.");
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
    Require(!Ok(Call(new { op = "restore", words, profile = "v5" })) &&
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
    Require(!Ok(Payment("quote", address, 25_000, "hybrid", coins)), "Canopy v2 cannot quote a hybrid spend.");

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

static object VerifyHybridWallet(string words, string legacyId, string address, Funding legacyCoin)
{
    const string profile = "v3";
    const long amount = 115_000;
    var network = Bitcoin.Instance.Shrincsnet;
    var v2 = Call(new { op = "restore", words, profile = "v2" });
    string v2Cache = Call(new { op = "addresses", branch = 0, start = 0, count = 1 }).GetProperty("cache").GetString()!;
    var opened = Call(new { op = "restore", words, profile });
    Require(Ok(opened), "Restore Canopy v3 from the public fixture.");
    string id = opened.GetProperty("id").GetString()!;
    Require(id != legacyId && id != v2.GetProperty("id").GetString() &&
        opened.GetProperty("profile").GetString() == profile && !opened.TryGetProperty("words", out _),
        "Canopy v3 uses a distinct wallet identity.");

    var rows = VerifyRecoveryProfile(words, profile);
    string[] expected = rows.Select(row => row.GetProperty("address").GetString()!).ToArray();
    string[] receive = expected[1..3];
    string[] change = expected[3..];
    Require(Addresses(0, 0, 1)[0] == expected[0] && Addresses(0, 10, 2).SequenceEqual(receive) &&
        Addresses(1, 0, 2).SequenceEqual(change), "Hybrid address batches reproduce the recovery vectors.");
    var schnorrKeys = new HashSet<string>();
    var shrincsKeys = new HashSet<string>();
    foreach (var row in rows)
    {
        int branch = row.GetProperty("branch").GetInt32();
        int index = row.GetProperty("index").GetInt32();
        var tree = Call(new { op = "tree", branch, index });
        var leaves = tree.GetProperty("leaves").EnumerateArray().ToArray();
        var root = new uint256(Convert.FromHexString(tree.GetProperty("root").GetString()!));
        Require(leaves.Length == 2 && leaves[0].GetProperty("name").GetString() == "Schnorr" &&
            leaves[1].GetProperty("name").GetString() == "Schnorr + SHRINCS" &&
            leaves[1].GetProperty("opcodes").EnumerateArray().Select(op => op.GetProperty("name").GetString())
                .SequenceEqual(["OP_PUSHBYTES_32", "OP_CHECKSIGVERIFY", "OP_PUSHBYTES_48", "OP_CHECKSHRINCS"]),
            "The tree inspection describes both leaves and hybrid opcodes.");
        foreach (var displayed in leaves)
        {
            var leaf = new TapScript(Script.FromHex(displayed.GetProperty("script").GetString()!),
                (TapLeafVersion)displayed.GetProperty("version").GetInt32());
            byte[] control = Convert.FromHexString(displayed.GetProperty("control").GetString()!);
            Require(control.Length == 33 && P2MRControlBlock.Parse(control).VerifyCommitment(leaf, root),
                "Both depth-one proofs commit to the v3 P2MR output.");
        }
        string normal = row.GetProperty("schnorrScript").GetString()!;
        string hybrid = row.GetProperty("shrincsScript").GetString()!;
        Require(hybrid.Length == 168 && schnorrKeys.Add(normal[2..66]) && schnorrKeys.Add(hybrid[2..66]) &&
            shrincsKeys.Add(hybrid[70..^2]), "Every address has distinct ordinary, hybrid Schnorr, and SHRINCS keys.");
    }

    CheckAddressCache(words, profile, expected[0], change[0]);
    var v3Cache = Call(new { op = "addresses", branch = 0, start = 0, count = 1, cache = v2Cache });
    Require(v3Cache.GetProperty("addresses")[0].GetString() == expected[0] &&
        v3Cache.GetProperty("cache").GetString() != v2Cache, "A fresh v3 wallet cannot load another profile's public keys.");

    var watch = Call(new { op = "watch", receiveCount = 1, changeCount = 2 });
    string[] descriptors = watch.GetProperty("receiveDescriptor").GetString()!.Split('\n')
        .Concat(watch.GetProperty("changeDescriptor").GetString()!.Split('\n')).ToArray();
    var watchRows = new[] { rows[0], rows[3], rows[4] };
    Require(descriptors.Length == watchRows.Length, "Watch export covers the requested receive and change ranges.");
    foreach (var (descriptor, row) in descriptors.Zip(watchRows))
    {
        string normal = row.GetProperty("schnorrScript").GetString()!;
        string hybrid = row.GetProperty("shrincsScript").GetString()!;
        var parsed = HashcoverDescriptor.Parse(descriptor, network);
        Require(descriptor.StartsWith($"mr({{pk({normal[2..66]}),raw({hybrid})}})#", StringComparison.Ordinal) &&
            !parsed.IsRanged && parsed.Derive().GetAddress(network).ToString() == row.GetProperty("address").GetString(),
            "The checksummed raw hybrid watch descriptor reproduces the P2MR address.");
    }

    var funding = network.CreateTransaction();
    funding.Inputs.Add(new OutPoint(uint256.One, 53));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(receive[0]));
    funding.Outputs.Add(Money.Satoshis(45_000), WalletApi.Destination(receive[1]));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(change[0]));
    funding.Outputs.Add(Money.Satoshis(1_000), WalletApi.Destination(expected[0]));
    string txid = funding.GetHash().ToString();
    string raw = funding.ToHex();
    Funding[] coins = [new(txid, 0, 55_000, 0, 10, raw), new(txid, 1, 45_000, 0, 11, raw), new(txid, 2, 55_000, 1, 0, raw)];
    Funding[] selectable = [.. coins, new(txid, 3, 1_000, 0, 0, raw)];
    Require(!Ok(Payment("quote", address, amount, "shrincs", coins)) &&
        !Ok(Payment("sign", address, 25_000, "schnorr", [legacyCoin])),
        "Canopy v3 rejects the SHRINCS-only mode and legacy funding.");
    Require(Payment("quote", address, 0, "schnorr", selectable).GetProperty("inputs").GetInt32() == 4 &&
        Payment("quote", address, 0, "hybrid", selectable).GetProperty("inputs").GetInt32() == 3 &&
        Payment("quote", address, 0, "hybrid", selectable, exactInputs: true).GetProperty("inputs").GetInt32() == 4,
        "Send max excludes an uneconomic hybrid input and honors exact coin selection.");

    using var keys = new SignetKeys(new Mnemonic(words, Wordlist.English), profile);
    var vectors = new List<object>();
    foreach (string mode in new[] { "schnorr", "hybrid" })
    {
        bool isHybrid = mode == "hybrid";
        int[] witnessSizes = isHybrid ? [5777, 64, 84, 33] : [64, 34, 33];
        var quote = Payment("quote", address, amount, mode, coins.Select(coin => coin with { raw = null }).ToArray());
        var draft = Payment("exportPsbt", address, amount, mode, coins);
        var signed = Payment("sign", address, amount, mode, coins);
        Require(Ok(quote) && Ok(draft) && Ok(signed), $"Quote, export, and sign with the v3 {mode} path.");
        foreach (string field in new[] { "amount", "fee", "total", "change", "vsize", "weight", "inputs", "selected" })
            Require(quote.GetProperty(field).GetRawText() == signed.GetProperty(field).GetRawText() &&
                draft.GetProperty(field).GetRawText() == signed.GetProperty(field).GetRawText(),
                $"The v3 {mode} quote and PSBT must match the signed transaction on {field}.");
        var transaction = Transaction.Parse(signed.GetProperty("hex").GetString()!, network);
        var prevouts = transaction.Inputs.Select(input => funding.Outputs[input.PrevOut.N]).ToArray();
        int weight = 3 * transaction.GetSerializedSize(TransactionOptions.None) + transaction.GetSerializedSize(TransactionOptions.Witness);
        int vsize = (weight + 3) / 4;
        Require(weight == (isHybrid ? 18_725 : 1_235) && transaction.GetVirtualSize() == vsize &&
            signed.GetProperty("weight").GetInt32() == weight && signed.GetProperty("vsize").GetInt32() == vsize &&
            transaction.Outputs[1].ScriptPubKey == WalletApi.Destination(change[1]) &&
            155_000 - transaction.TotalOut.Satoshi == vsize * 2,
            "Both v3 paths use exact weight and fees and the v3 change address.");
        Require(prevouts.Length == 3 && VerifyInputs(transaction, prevouts) && transaction.Inputs.All(input =>
                WitnessPushes(input.WitScript).Select(push => push.Length).SequenceEqual(witnessSizes)),
            "The interpreter accepts each signature and the expected v3 witness layout.");

        string[] prevoutScripts = prevouts.Select(prevout => prevout.ScriptPubKey.ToHex()).ToArray();
        var inspected = Call(new { op = "inspect", hex = transaction.ToHex(), prevoutScripts });
        string[] witnessRoles = isHybrid
            ? ["SHRINCS signature", "Schnorr signature", "Tapscript", "Control block"]
            : ["Schnorr signature", "Tapscript", "Control block"];
        Require(Ok(inspected) && inspected.GetProperty("weight").GetInt32() == weight &&
            inspected.GetProperty("inputDetails").EnumerateArray().All(input =>
                input.GetProperty("path").GetString() == "p2mr-script" &&
                input.GetProperty("witness").EnumerateArray().Select(push => push.GetString()!.Length / 2)
                    .SequenceEqual(witnessSizes) &&
                input.GetProperty("witnessRoles").EnumerateArray().Select(role => role.GetString()).SequenceEqual(witnessRoles) &&
                input.GetProperty("leaf").GetProperty("name").GetString() == (isHybrid ? "Schnorr + SHRINCS" : "Schnorr")),
            "Transaction inspection labels the committed v3 path and each witness element.");

        string signedBase64 = signed.GetProperty("psbt").GetString()!;
        var imported = Payment("importPsbt", address, amount, mode, coins, signedBase64);
        Require(Ok(imported) && imported.GetProperty("hex").GetString() == transaction.ToHex(),
            "Import the finalized PSBT for the same reviewed v3 path.");
        Require(!Ok(Payment("importPsbt", address, amount + 1, mode, coins, signedBase64)) &&
            !Ok(Payment("importPsbt", address, amount, isHybrid ? "schnorr" : "hybrid", coins, signedBase64)),
            "Reject a changed v3 payment or signing path.");
        string draftBase64 = draft.GetProperty("psbt").GetString()!;
        Require(!Ok(Payment("importPsbt", address, amount, mode, coins, draftBase64)), "Reject an unsigned v3 PSBT.");
        if (isHybrid)
        {
            foreach (var mutate in new Func<byte[][], byte[][]>[]
            {
                pushes => { pushes[0][1] ^= 1; return pushes; },
                pushes => { pushes[1][1] ^= 1; return pushes; },
                pushes => pushes[1..],
                pushes => [pushes[0], .. pushes[2..]],
                pushes => [pushes[1], pushes[0], .. pushes[2..]],
            })
            {
                var corrupted = PSBT.Parse(signedBase64, network);
                var input = corrupted.Inputs[0];
                input.FinalScriptWitness = new WitScript(mutate(WitnessPushes(input.FinalScriptWitness!)));
                Require(!VerifyInputs(corrupted.ExtractTransaction(), prevouts) &&
                    !Ok(Payment("importPsbt", address, amount, mode, coins, corrupted.ToBase64())),
                    "Reject corrupt, missing, or reordered signatures in the hybrid witness.");
            }
        }

        var partial = PSBT.Parse(draftBase64, network);
        var shrincsOnly = PSBT.Parse(draftBase64, network);
        foreach (var input in partial.Inputs)
        {
            var coin = coins.Single(coin => coin.vout == input.PrevOut.N);
            var path = input.GetHashcoverPaths().Single();
            using var schnorr = isHybrid ? keys.HybridSchnorr(coin.branch, coin.index) : keys.Schnorr(coin.branch, coin.index);
            input.SignHashcover(path, schnorr);
            if (isHybrid)
            {
                using var shrincs = keys.Shrincs(coin.branch, coin.index);
                var pqSignature = input.SignHashcover(path, shrincs);
                var pqField = input.Unknown.Single(entry => entry.Value.AsSpan().SequenceEqual(pqSignature.ToBytes()));
                shrincsOnly.Inputs[(int)input.Index].Unknown.Add(pqField.Key, pqField.Value);
            }
        }
        Require(Ok(Payment("importPsbt", address, amount, mode, coins, partial.ToBase64())),
            "Finalize a v3 PSBT from every required partial signature.");
        if (isHybrid)
        {
            var pqField = partial.Inputs[0].Unknown.Single(entry => entry.Value.Length == 5777);
            Require(partial.Inputs[0].Unknown.Remove(pqField.Key) &&
                !Ok(Payment("importPsbt", address, amount, mode, coins, partial.ToBase64())) &&
                !Ok(Payment("importPsbt", address, amount, mode, coins, shrincsOnly.ToBase64())),
                "Reject a hybrid partial PSBT whenever a required SHRINCS or Schnorr signature is missing.");
            foreach (var input in shrincsOnly.Inputs)
            {
                var coin = coins.Single(coin => coin.vout == input.PrevOut.N);
                using var ordinaryKey = keys.Schnorr(coin.branch, coin.index);
                input.SignHashcover(input.GetHashcoverPaths().Single(), ordinaryKey);
            }
            Require(!Ok(Payment("importPsbt", address, amount, mode, coins, shrincsOnly.ToBase64())),
                "A valid ordinary Schnorr signature cannot replace the distinct hybrid Schnorr key.");
        }
        Console.WriteLine($"Canopy v3 {mode}: three inputs, {weight} WU, {vsize} vB, {vsize * 2} sats fee.");
        vectors.Add(new
        {
            mode, transaction = transaction.ToHex(),
            prevouts = prevouts.Select(output => Convert.ToHexStringLower(output.ToBytes())).ToArray()
        });
    }
    return new { id, firstReceive = expected[0], receive, change, coins, vectors };

    static byte[][] WitnessPushes(WitScript script) =>
        Enumerable.Range(0, script.PushCount).Select(index => script.GetUnsafePush(index).ToArray()).ToArray();
}

static object VerifyHashstoneWallet(string words, string legacyId, string address, Funding legacyCoin)
{
    const string profile = "v4";
    const long amount = 115_000;
    var network = Bitcoin.Instance.Shrincsnet;
    var v3 = Call(new { op = "restore", words, profile = "v3" });
    string v3Cache = Call(new { op = "addresses", branch = 0, start = 0, count = 1 }).GetProperty("cache").GetString()!;
    var opened = Call(new { op = "restore", words, profile });
    Require(Ok(opened), "Restore Canopy v4 from the public fixture.");
    string id = opened.GetProperty("id").GetString()!;
    Require(id != legacyId && id != v3.GetProperty("id").GetString() &&
        opened.GetProperty("profile").GetString() == profile && !opened.TryGetProperty("words", out _),
        "Canopy v4 uses a distinct wallet identity.");

    var rows = VerifyRecoveryProfile(words, profile);
    string[] expected = rows.Select(row => row.GetProperty("address").GetString()!).ToArray();
    string[] receive = expected[1..3];
    string[] change = expected[3..];
    Require(Addresses(0, 0, 1)[0] == expected[0] && Addresses(0, 10, 2).SequenceEqual(receive) &&
        Addresses(1, 0, 2).SequenceEqual(change), "Hashstone address batches reproduce the recovery vectors.");

    var schnorrKeys = new HashSet<string>();
    var p521Keys = new HashSet<string>();
    var shrincsKeys = new HashSet<string>();
    foreach (var row in rows)
    {
        int branch = row.GetProperty("branch").GetInt32();
        int index = row.GetProperty("index").GetInt32();
        var tree = Call(new { op = "tree", branch, index });
        var leaves = tree.GetProperty("leaves").EnumerateArray().ToArray();
        var root = new uint256(Convert.FromHexString(tree.GetProperty("root").GetString()!));
        Require(leaves.Length == 2 && leaves[0].GetProperty("name").GetString() == "Schnorr" &&
            leaves[1].GetProperty("name").GetString() == "P-521 + SHRINCS" &&
            leaves[1].GetProperty("opcodes").EnumerateArray().Select(op => op.GetProperty("name").GetString())
                .SequenceEqual(["OP_PUSHBYTES_66", "OP_CHECKSIGVERIFY", "OP_PUSHBYTES_48", "OP_CHECKSHRINCS"]),
            "The tree inspection describes both leaves and Hashstone opcodes.");
        foreach (var displayed in leaves)
        {
            var leaf = new TapScript(Script.FromHex(displayed.GetProperty("script").GetString()!),
                (TapLeafVersion)displayed.GetProperty("version").GetInt32());
            byte[] control = Convert.FromHexString(displayed.GetProperty("control").GetString()!);
            Require(control.Length == 33 && P2MRControlBlock.Parse(control).VerifyCommitment(leaf, root),
                "Both depth-one proofs commit to the v4 P2MR output.");
        }
        var derivation = tree.GetProperty("derivation");
        Require(derivation.GetProperty("profile").GetString() == "Canopy v4" &&
            derivation.GetProperty("p521Path").GetString() == row.GetProperty("p521Path").GetString() &&
            !derivation.TryGetProperty("hybridSchnorrPath", out _),
            "The tree inspection reports the v4 BIP32, libp521/v4, and SHRINCS paths.");
        string normal = row.GetProperty("schnorrScript").GetString()!;
        string hybrid = row.GetProperty("shrincsScript").GetString()!;
        Require(hybrid.Length == 236 && schnorrKeys.Add(normal[2..66]) && p521Keys.Add(hybrid[2..134]) &&
            shrincsKeys.Add(hybrid[138..^2]) &&
            P521PublicKey.TryCreate(Convert.FromHexString(hybrid[2..134]), out _),
            "Every address has distinct ordinary Schnorr, P-521, and SHRINCS keys.");
    }

    var v4WithV3Cache = Call(new { op = "addresses", branch = 0, start = 0, count = 1, cache = v3Cache });
    Require(v4WithV3Cache.GetProperty("addresses")[0].GetString() == expected[0] &&
        v4WithV3Cache.GetProperty("cache").GetString() != v3Cache,
        "A fresh v4 wallet cannot load another profile's public keys.");
    CheckAddressCache(words, profile, expected[0], change[0]);

    var watch = Call(new { op = "watch", receiveCount = 1, changeCount = 2 });
    string[] descriptors = watch.GetProperty("receiveDescriptor").GetString()!.Split('\n')
        .Concat(watch.GetProperty("changeDescriptor").GetString()!.Split('\n')).ToArray();
    var watchRows = new[] { rows[0], rows[3], rows[4] };
    Require(descriptors.Length == watchRows.Length, "Watch export covers the requested receive and change ranges.");
    foreach (var (descriptor, row) in descriptors.Zip(watchRows))
    {
        string normal = row.GetProperty("schnorrScript").GetString()!;
        string hybrid = row.GetProperty("shrincsScript").GetString()!;
        var parsed = HashcoverDescriptor.Parse(descriptor, network);
        Require(descriptor.StartsWith($"mr({{pk({normal[2..66]}),raw({hybrid})}})#", StringComparison.Ordinal) &&
            !parsed.IsRanged && parsed.Derive().GetAddress(network).ToString() == row.GetProperty("address").GetString(),
            "The checksummed raw Hashstone watch descriptor reproduces the P2MR address.");
    }

    var funding = network.CreateTransaction();
    funding.Inputs.Add(new OutPoint(uint256.One, 54));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(receive[0]));
    funding.Outputs.Add(Money.Satoshis(45_000), WalletApi.Destination(receive[1]));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(change[0]));
    funding.Outputs.Add(Money.Satoshis(1_000), WalletApi.Destination(expected[0]));
    string txid = funding.GetHash().ToString();
    string raw = funding.ToHex();
    Funding[] coins = [new(txid, 0, 55_000, 0, 10, raw), new(txid, 1, 45_000, 0, 11, raw), new(txid, 2, 55_000, 1, 0, raw)];
    Funding[] selectable = [.. coins, new(txid, 3, 1_000, 0, 0, raw)];
    var invalidMode = Call(new { op = "quote", address, amount, mode = "shrincs", changeIndex = 1, rate = 2, coins });
    Require(!Ok(invalidMode) && invalidMode.GetProperty("error").GetString()!.Contains("P-521 + SHRINCS"),
        "Canopy v4 rejects the SHRINCS-only mode with Hashstone guidance.");
    Require(!Ok(Payment("sign", address, 25_000, "schnorr", [legacyCoin])),
        "Canopy v4 rejects legacy funding.");
    Require(Payment("quote", address, 0, "schnorr", selectable).GetProperty("inputs").GetInt32() == 4 &&
        Payment("quote", address, 0, "hybrid", selectable).GetProperty("inputs").GetInt32() == 3 &&
        Payment("quote", address, 0, "hybrid", selectable, exactInputs: true).GetProperty("inputs").GetInt32() == 4,
        "Send max excludes an uneconomic Hashstone input and honors exact coin selection.");

    using var keys = new SignetKeys(new Mnemonic(words, Wordlist.English), profile);
    var vectors = new List<object>();
    foreach (string mode in new[] { "schnorr", "hybrid" })
    {
        bool isHybrid = mode == "hybrid";
        int[] witnessSizes = isHybrid ? [5777, 132, 118, 33] : [64, 34, 33];
        var quote = Payment("quote", address, amount, mode, coins.Select(coin => coin with { raw = null }).ToArray());
        var draft = Payment("exportPsbt", address, amount, mode, coins);
        var signed = Payment("sign", address, amount, mode, coins);
        Require(Ok(quote) && Ok(draft) && Ok(signed), $"Quote, export, and sign with the v4 {mode} path.");
        foreach (string field in new[] { "amount", "fee", "total", "change", "vsize", "weight", "inputs", "selected" })
            Require(quote.GetProperty(field).GetRawText() == signed.GetProperty(field).GetRawText() &&
                draft.GetProperty(field).GetRawText() == signed.GetProperty(field).GetRawText(),
                $"The v4 {mode} quote and PSBT must match the signed transaction on {field}.");
        var transaction = Transaction.Parse(signed.GetProperty("hex").GetString()!, network);
        var prevouts = transaction.Inputs.Select(input => funding.Outputs[input.PrevOut.N]).ToArray();
        int weight = 3 * transaction.GetSerializedSize(TransactionOptions.None) + transaction.GetSerializedSize(TransactionOptions.Witness);
        int vsize = (weight + 3) / 4;
        Require(weight == (isHybrid ? 19_031 : 1_235) && transaction.GetVirtualSize() == vsize &&
            signed.GetProperty("weight").GetInt32() == weight && signed.GetProperty("vsize").GetInt32() == vsize &&
            transaction.Outputs[1].ScriptPubKey == WalletApi.Destination(change[1]) &&
            155_000 - transaction.TotalOut.Satoshi == vsize * 2,
            "Both v4 paths use exact weight and fees and the v4 change address.");
        Require(prevouts.Length == 3 && VerifyInputs(transaction, prevouts, WalletApi.HashstoneValidationFlags) &&
            transaction.Inputs.All(input => WitnessPushes(input.WitScript).Select(push => push.Length).SequenceEqual(witnessSizes)),
            "The Hashstone interpreter accepts each P-521/SHRINCS signature and the expected v4 witness layout.");

        string[] prevoutScripts = prevouts.Select(prevout => prevout.ScriptPubKey.ToHex()).ToArray();
        var inspected = Call(new { op = "inspect", hex = transaction.ToHex(), prevoutScripts });
        string[] witnessRoles = isHybrid
            ? ["SHRINCS signature", "P-521 signature", "Tapscript", "Control block"]
            : ["Schnorr signature", "Tapscript", "Control block"];
        Require(Ok(inspected) && inspected.GetProperty("weight").GetInt32() == weight &&
            inspected.GetProperty("inputDetails").EnumerateArray().All(input =>
                input.GetProperty("path").GetString() == "p2mr-script" &&
                input.GetProperty("witness").EnumerateArray().Select(push => push.GetString()!.Length / 2)
                    .SequenceEqual(witnessSizes) &&
                input.GetProperty("witnessRoles").EnumerateArray().Select(role => role.GetString()).SequenceEqual(witnessRoles) &&
                input.GetProperty("leaf").GetProperty("name").GetString() == (isHybrid ? "P-521 + SHRINCS" : "Schnorr")),
            "Transaction inspection labels the committed v4 path and each witness element.");

        string signedBase64 = signed.GetProperty("psbt").GetString()!;
        var imported = Payment("importPsbt", address, amount, mode, coins, signedBase64);
        Require(Ok(imported) && imported.GetProperty("hex").GetString() == transaction.ToHex(),
            "Import the finalized PSBT for the same reviewed v4 path.");
        Require(!Ok(Payment("importPsbt", address, amount + 1, mode, coins, signedBase64)) &&
            !Ok(Payment("importPsbt", address, amount, isHybrid ? "schnorr" : "hybrid", coins, signedBase64)),
            "Reject a changed v4 payment or signing path.");
        string draftBase64 = draft.GetProperty("psbt").GetString()!;
        Require(!Ok(Payment("importPsbt", address, amount, mode, coins, draftBase64)), "Reject an unsigned v4 PSBT.");
        if (isHybrid)
        {
            foreach (var mutate in new Func<byte[][], byte[][]>[]
            {
                pushes => { pushes[0][1] ^= 1; return pushes; },
                pushes => { pushes[1][1] ^= 1; return pushes; },
                pushes => pushes[1..],
                pushes => [pushes[0], .. pushes[2..]],
                pushes => [pushes[1], pushes[0], .. pushes[2..]],
            })
            {
                var corrupted = PSBT.Parse(signedBase64, network);
                var input = corrupted.Inputs[0];
                input.FinalScriptWitness = new WitScript(mutate(WitnessPushes(input.FinalScriptWitness!)));
                Require(!VerifyInputs(corrupted.ExtractTransaction(), prevouts, WalletApi.HashstoneValidationFlags) &&
                    !Ok(Payment("importPsbt", address, amount, mode, coins, corrupted.ToBase64())),
                    "Reject corrupt, missing, or reordered signatures in the Hashstone witness.");
            }
        }

        var partial = PSBT.Parse(draftBase64, network);
        var p521Only = PSBT.Parse(draftBase64, network);
        var shrincsOnly = PSBT.Parse(draftBase64, network);
        foreach (var input in partial.Inputs)
        {
            var coin = coins.Single(coin => coin.vout == input.PrevOut.N);
            var path = input.GetHashcoverPaths().Single();
            if (isHybrid)
            {
                using var p521 = keys.P521(coin.branch, coin.index);
                input.SignHashcover(path, p521);
                p521Only.Inputs[(int)input.Index].SignHashcover(path, p521);
                using var shrincs = keys.Shrincs(coin.branch, coin.index);
                var pqSignature = input.SignHashcover(path, shrincs);
                var pqField = input.Unknown.Single(entry => entry.Value.AsSpan().SequenceEqual(pqSignature.ToBytes()));
                shrincsOnly.Inputs[(int)input.Index].Unknown.Add(pqField.Key, pqField.Value);
            }
            else
            {
                using var schnorr = keys.Schnorr(coin.branch, coin.index);
                input.SignHashcover(path, schnorr);
            }
        }
        Require(Ok(Payment("importPsbt", address, amount, mode, coins, partial.ToBase64())),
            "Finalize a v4 PSBT from every required partial signature.");
        if (isHybrid)
        {
            Require(!Ok(Payment("importPsbt", address, amount, mode, coins, p521Only.ToBase64())) &&
                !Ok(Payment("importPsbt", address, amount, mode, coins, shrincsOnly.ToBase64())),
                "Reject a v4 hybrid partial PSBT whenever a required P-521 or SHRINCS signature is missing.");
            var shrincsField = partial.Inputs[0].Unknown.Single(entry => entry.Value.Length == 5777);
            var p521Field = partial.Inputs[0].Unknown.Single(entry => entry.Value.Length == 132);
            Require(partial.Inputs[0].Unknown.Remove(shrincsField.Key) &&
                !Ok(Payment("importPsbt", address, amount, mode, coins, partial.ToBase64())),
                "Reject a v4 hybrid PSBT with its SHRINCS signature removed.");
            Require(partial.Inputs[0].Unknown.Remove(p521Field.Key) &&
                !Ok(Payment("importPsbt", address, amount, mode, coins, partial.ToBase64())),
                "Reject a v4 hybrid PSBT with its P-521 signature removed.");
            var ordinaryInstead = PSBT.Parse(shrincsOnly.ToBase64(), network);
            foreach (var input in ordinaryInstead.Inputs)
            {
                var coin = coins.Single(coin => coin.vout == input.PrevOut.N);
                using var ordinaryKey = keys.Schnorr(coin.branch, coin.index);
                input.SignHashcover(input.GetHashcoverPaths().Single(), ordinaryKey);
            }
            Require(!Ok(Payment("importPsbt", address, amount, mode, coins, ordinaryInstead.ToBase64())),
                "A valid ordinary Schnorr signature cannot replace the P-521 key in a v4 hybrid leaf.");
        }
        Console.WriteLine($"Canopy v4 {mode}: three inputs, {weight} WU, {vsize} vB, {vsize * 2} sats fee.");
        vectors.Add(new
        {
            mode, transaction = transaction.ToHex(),
            prevouts = prevouts.Select(output => Convert.ToHexStringLower(output.ToBytes())).ToArray()
        });
    }
    return new { id, firstReceive = expected[0], receive, change, coins, vectors };

    static byte[][] WitnessPushes(WitScript script) =>
        Enumerable.Range(0, script.PushCount).Select(index => script.GetUnsafePush(index).ToArray()).ToArray();
}

static object VerifyRegistryWallet(string words, string address, Funding legacyCoin)
{
    var restored = Call(new { op = "restore", words, profile = "v4" });
    string id = restored.GetProperty("id").GetString()!;
    Require(restored.GetProperty("registry").GetBoolean() && restored.GetProperty("policy").GetString() == "v4",
        "Canopy v4 opens the policy-registry wallet.");
    var policies = restored.GetProperty("policies").EnumerateArray().ToArray();
    Require(policies.Select(policy => policy.GetProperty("id").GetString()).SequenceEqual(["v4", "v5", "v6", "v7"]) &&
        policies.Single(policy => policy.GetProperty("active").GetBoolean()).GetProperty("id").GetString() == "v4",
        "The registry exposes v4-v7 with v4 active by default.");

    string Address(string policy, uint branch, uint index) => Call(new
    {
        op = "addresses", policy, branch, start = index, count = 1
    }).GetProperty("addresses")[0].GetString()!;

    var addresses = new Dictionary<string, string>();
    var leafKeys = new HashSet<string>();
    foreach (var policy in policies)
    {
        string policyId = policy.GetProperty("id").GetString()!;
        var rotated = Call(new { op = "rotatePolicy", policy = policyId });
        Require(Ok(rotated) && rotated.GetProperty("id").GetString() == id &&
            rotated.GetProperty("profile").GetString() == "v4" && rotated.GetProperty("policy").GetString() == policyId &&
            rotated.GetProperty("policies").EnumerateArray().Single(item => item.GetProperty("active").GetBoolean())
                .GetProperty("id").GetString() == policyId,
            "Rotating policy keeps the same wallet identity and changes only the active policy.");
        addresses[policyId] = Address(policyId, 0, 10);
        var tree = Call(new { op = "tree", branch = 0, index = 10, policy = policyId });
        Require(tree.GetProperty("policy").GetString() == policyId, "Tree inspection reports the address policy.");
        var leaves = tree.GetProperty("leaves").EnumerateArray().ToArray();
        var derivation = tree.GetProperty("derivation");
        Require(derivation.GetProperty("profile").GetString() == $"Canopy {policyId}", "Derivation metadata follows the policy.");
        foreach (var leaf in leaves)
        {
            string script = leaf.GetProperty("script").GetString()!;
            Require(leafKeys.Add(script), "Every policy and slot has distinct leaf material.");
            Require(Convert.FromHexString(leaf.GetProperty("control").GetString()!).Length is 1 or 33,
                "Single-leaf and two-leaf P2MR trees use the expected proof lengths.");
        }
        Require(tree.GetProperty("root").GetString() is { Length: 64 }, "The P2MR root is 32 bytes.");
        if (policyId == "v5")
        {
            Require(leaves.Length == 1 && leaves[0].GetProperty("name").GetString() == "P-521 + SHRINCS" &&
                Convert.FromHexString(leaves[0].GetProperty("control").GetString()!).Length == 1 &&
                tree.GetProperty("root").GetString() == leaves[0].GetProperty("hash").GetString() &&
                !derivation.TryGetProperty("schnorrPath", out _) && derivation.TryGetProperty("p521Path", out _),
                "Canopy v5 is a single P-521 + SHRINCS leaf with no secp256k1 path.");
        }
        if (policyId == "v7")
        {
            Require(leaves.Length == 1 && leaves[0].GetProperty("name").GetString() == "Schnorr + SHRINCS" &&
                Convert.FromHexString(leaves[0].GetProperty("control").GetString()!).Length == 1 &&
                tree.GetProperty("root").GetString() == leaves[0].GetProperty("hash").GetString() &&
                !derivation.TryGetProperty("p521Path", out _) && derivation.TryGetProperty("schnorrPath", out _),
                "Canopy v7 is a single Schnorr + SHRINCS leaf with no NIST curve path.");
        }
        if (policyId == "v6")
        {
            Require(leaves.Length == 2 &&
                leaves.Select(leaf => leaf.GetProperty("name").GetString()).OrderBy(name => name)
                    .SequenceEqual(new[] { "P-521 + SHRINCS", "Schnorr + SHRINCS" }) &&
                leaves.All(leaf => Convert.FromHexString(leaf.GetProperty("control").GetString()!).Length == 33) &&
                derivation.TryGetProperty("schnorrPath", out _) && derivation.TryGetProperty("p521Path", out _),
                "Canopy v6 commits to Schnorr + SHRINCS and P-521 + SHRINCS with no ECC-only or SHRINCS-only leaf.");
        }
        var descriptorReply = Call(new
        {
            op = "watch",
            addresses = new[] { new { branch = 0, index = 10, policy = policyId } }
        });
        var descriptor = descriptorReply.GetProperty("descriptors")[0].GetProperty("descriptor").GetString()!;
        Require(HashcoverDescriptor.Parse(descriptor, Bitcoin.Instance.Shrincsnet).Derive().GetAddress(Bitcoin.Instance.Shrincsnet).ToString() ==
            addresses[policyId], "Policy-specific watch descriptors reconstruct the same address.");
    }
    Require(addresses.Values.Distinct().Count() == 4, "Each policy has an independent HD receive branch.");

    Require(!Ok(Call(new { op = "rotatePolicy", policy = "v1" })), "The registry rejects legacy-only policies.");
    Require(!Ok(Call(new { op = "restore", words, profile = "v2", policy = "v5" })),
        "Legacy wallets reject registry-only policy selection.");

    var funding = Bitcoin.Instance.Shrincsnet.CreateTransaction();
    funding.Inputs.Add(new OutPoint(uint256.One, 55));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(Address("v4", 0, 10)));
    funding.Outputs.Add(Money.Satoshis(45_000), WalletApi.Destination(Address("v5", 0, 10)));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(Address("v6", 0, 10)));
    funding.Outputs.Add(Money.Satoshis(55_000), WalletApi.Destination(Address("v7", 0, 10)));
    string fundingId = funding.GetHash().ToString();
    string raw = funding.ToHex();
    Funding[] coins =
    [
        new(fundingId, 0, 55_000, 0, 10, raw, "v4"),
        new(fundingId, 1, 45_000, 0, 10, raw, "v5"),
        new(fundingId, 2, 55_000, 0, 10, raw, "v6"),
        new(fundingId, 3, 55_000, 0, 10, raw, "v7")
    ];

    Require(Ok(Call(new { op = "rotatePolicy", policy = "v6" })), "Rotate to the dual-hybrid vault.");
    var mixedDraft = Payment("quote", address, 150_000, "hybrid", coins.Select(coin => coin with { raw = null }).ToArray(),
        exactInputs: true, changePolicy: "v6");
    Require(Ok(mixedDraft) && mixedDraft.GetProperty("inputs").GetInt32() == 4 &&
        mixedDraft.GetProperty("changePolicy").GetString() == "v6" &&
        mixedDraft.GetProperty("inputSpending").EnumerateArray().All(item =>
            item.GetProperty("mode").GetString() == (item.GetProperty("policy").GetString() == "v7" ? "schnorr-shrincs" : "p521-shrincs")),
        "Hybrid spend mode maps each input to its policy's hybrid leaf and keeps change on the active policy.");
    var mixedSigned = Payment("sign", address, 150_000, "hybrid", coins, exactInputs: true, changePolicy: "v6");
    Require(Ok(mixedSigned), "Sign a transaction mixing old and new policies.");
    var mixedTx = Transaction.Parse(mixedSigned.GetProperty("hex").GetString()!, Bitcoin.Instance.Shrincsnet);
    var mixedPrevouts = mixedTx.Inputs.Select(input => funding.Outputs[input.PrevOut.N]).ToArray();
    Require(VerifyInputs(mixedTx, mixedPrevouts, WalletApi.HashstoneValidationFlags) &&
        mixedTx.Outputs[1].ScriptPubKey == WalletApi.Destination(Address("v6", 1, 1)),
        "Mixed-policy spend validates and sends change to the active policy.");
    Require(Ok(Payment("importPsbt", address, 150_000, "hybrid", coins,
        mixedSigned.GetProperty("psbt").GetString(), exactInputs: true, changePolicy: "v6")),
        "Import the finalized mixed-policy PSBT.");
    string[] mixedPrevoutScripts = mixedPrevouts.Select(prevout => prevout.ScriptPubKey.ToHex()).ToArray();
    var inspected = Call(new { op = "inspect", hex = mixedTx.ToHex(), prevoutScripts = mixedPrevoutScripts });
    Require(inspected.GetProperty("inputDetails").EnumerateArray().All(input =>
        input.GetProperty("path").GetString() == "p2mr-script" &&
        input.GetProperty("leaf").GetProperty("name").GetString() is "P-521 + SHRINCS" or "Schnorr + SHRINCS" &&
        input.GetProperty("witnessRoles")[0].GetString() == "SHRINCS signature"),
        "Witness inspection identifies both hybrid families.");

    var p521Quote = Payment("quote", address, 120_000, "p521-shrincs", coins[..3], changePolicy: "v6");
    Require(Ok(p521Quote) && p521Quote.GetProperty("inputSpending").EnumerateArray()
        .All(item => item.GetProperty("mode").GetString() == "p521-shrincs"),
        "Explicit P-521 + SHRINCS mode selects only that path.");
    var noNistQuote = Payment("quote", address, 80_000, "schnorr-shrincs", coins[2..], changePolicy: "v6");
    Require(Ok(noNistQuote) && noNistQuote.GetProperty("inputSpending").EnumerateArray()
        .All(item => item.GetProperty("mode").GetString() == "schnorr-shrincs"),
        "Explicit Schnorr + SHRINCS mode selects only that path.");
    Require(Ok(Payment("quote", address, 20_000, "schnorr", [coins[0]], changePolicy: "v4")) &&
        !Ok(Payment("quote", address, 20_000, "schnorr", [coins[1]], changePolicy: "v5")) &&
        !Ok(Payment("quote", address, 20_000, "p521-shrincs", [coins[3]], changePolicy: "v7")) &&
        !Ok(Payment("quote", address, 20_000, "shrincs", [coins[1]], changePolicy: "v5")),
        "Each policy rejects unavailable spend paths.");
    Require(Ok(Payment("quote", address, 0, "hybrid", coins.Select(coin => coin with { raw = null }).ToArray(), changePolicy: "v6")) &&
        !Ok(Payment("quote", address, 0, "schnorr", coins.Select(coin => coin with { raw = null }).ToArray(), changePolicy: "v4")),
        "Send maximum uses every compatible policy and rejects silent exclusion.");

    // At 2 sat/vB, the v4 input costs 3,114 sats to add, but v7 costs only 3,048.
    Funding[] candidates = [coins[1] with { raw = null }, coins[0] with { value = 3_070, raw = null },
        coins[3] with { value = 3_060, raw = null }];
    var max = Payment("quote", address, 0, "hybrid", candidates, changePolicy: "v6");
    Require(Ok(max) && max.GetProperty("amount").GetInt64() == 41_828 &&
        Ok(Payment("quote", address, 41_828, "hybrid", candidates, changePolicy: "v6")),
        "Skip an uneconomic v4 input without overlooking a smaller, cheaper v7 input.");

    var v5Signed = Payment("sign", address, 25_000, "p521-shrincs", [coins[1]], changePolicy: "v5");
    Require(Ok(v5Signed), "Sign a Canopy v5 single-leaf spend.");
    var v5Tx = Transaction.Parse(v5Signed.GetProperty("hex").GetString()!, Bitcoin.Instance.Shrincsnet);
    Require(v5Tx.Inputs[0].WitScript.PushCount == 4 &&
        v5Tx.Inputs[0].WitScript.GetUnsafePush(0).Length == ShrincsPublicKey.StatelessSignatureSize &&
        v5Tx.Inputs[0].WitScript.GetUnsafePush(1).Length == P521PublicKey.SignatureSize &&
        VerifyInputs(v5Tx, [funding.Outputs[1]], WalletApi.HashstoneValidationFlags) &&
        v5Tx.Outputs[1].ScriptPubKey == WalletApi.Destination(Address("v5", 1, 1)),
        "Canopy v5 uses the P-521 + SHRINCS single-leaf witness.");

    var v7Signed = Payment("sign", address, 20_000, "schnorr-shrincs", [coins[3]], changePolicy: "v7");
    Require(Ok(v7Signed), "Sign a Canopy v7 single-leaf spend.");
    var v7Tx = Transaction.Parse(v7Signed.GetProperty("hex").GetString()!, Bitcoin.Instance.Shrincsnet);
    Require(v7Tx.Inputs[0].WitScript.PushCount == 4 &&
        v7Tx.Inputs[0].WitScript.GetUnsafePush(0).Length == ShrincsPublicKey.StatelessSignatureSize &&
        v7Tx.Inputs[0].WitScript.GetUnsafePush(1).Length == 64 &&
        VerifyInputs(v7Tx, [funding.Outputs[3]], WalletApi.LegacyValidationFlags) &&
        v7Tx.Outputs[1].ScriptPubKey == WalletApi.Destination(Address("v7", 1, 1)),
        "Canopy v7 uses the Schnorr + SHRINCS single-leaf witness.");

    foreach (string mode in new[] { "schnorr-shrincs", "p521-shrincs" })
    {
        var signed = Payment("sign", address, 20_000, mode, [coins[2]], changePolicy: "v6");
        Require(Ok(signed) && signed.GetProperty("inputSpending")[0].GetProperty("mode").GetString() == mode,
            $"Canopy v6 can spend through {mode}.");
        var tx = Transaction.Parse(signed.GetProperty("hex").GetString()!, Bitcoin.Instance.Shrincsnet);
        Require(VerifyInputs(tx, [funding.Outputs[2]], WalletApi.HashstoneValidationFlags),
            $"Canopy v6 {mode} validates under Hashstone rules.");
    }

    Require(Ok(Call(new { op = "rotatePolicy", policy = "v5" })) &&
        Address("v5", 0, 0) == Call(new { op = "addresses", branch = 0, start = 0, count = 1 })
            .GetProperty("addresses")[0].GetString(),
        "After rotation the next receive address uses the new policy.");
    var nextChange = Payment("sign", address, 25_000, "p521-shrincs", [coins[0]], changePolicy: "v5");
    Require(Ok(nextChange) && Transaction.Parse(nextChange.GetProperty("hex").GetString()!, Bitcoin.Instance.Shrincsnet)
        .Outputs[1].ScriptPubKey == WalletApi.Destination(Address("v5", 1, 1)),
        "The next spend sends change to the newly active policy.");

    var v5Cache = Call(new { op = "addresses", policy = "v5", branch = 0, start = 0, count = 1 });
    string v5CacheText = v5Cache.GetProperty("cache").GetString()!;
    Require(Convert.FromBase64String(v5CacheText).Length == ShrincsPublicKey.Size + P521PublicKey.Size + 32,
        "Canopy v5 caches SHRINCS and P-521 keys independently.");
    var v7Cache = Call(new { op = "addresses", policy = "v7", branch = 0, start = 0, count = 1 });
    Require(Convert.FromBase64String(v7Cache.GetProperty("cache").GetString()!).Length == ShrincsPublicKey.Size + 32,
        "Canopy v7 caches only its SHRINCS key.");
    var crossPolicy = Call(new { op = "addresses", policy = "v6", branch = 0, start = 0, count = 1, cache = v5CacheText });
    Require(crossPolicy.GetProperty("addresses")[0].GetString() == Address("v6", 0, 0) &&
        crossPolicy.GetProperty("cache").GetString() != v5CacheText,
        "A policy-specific cache cannot import another policy's key material.");

    Require(!Ok(Payment("sign", address, 20_000, "schnorr-shrincs", [legacyCoin with { policy = "v2" }], changePolicy: "v6")),
        "A registry wallet cannot spend a legacy funding output.");
    var again = Call(new { op = "restore", words, profile = "v4", policy = "v6" });
    Require(Ok(again) && again.GetProperty("id").GetString() == id && again.GetProperty("policy").GetString() == "v6" &&
        Address("v6", 0, 10) == addresses["v6"],
        "Restoring the same words and policy recovers the same wallet identity and policy addresses.");

    var recoveryV5 = Call(new { op = "restore", words, profile = "v4", policy = "v5" });
    var recoveryV5Address = Call(new { op = "addresses", policy = "v5", branch = 0, start = 0, count = 1 })
        .GetProperty("addresses")[0].GetString();
    Require(Ok(recoveryV5) && recoveryV5Address == Address("v5", 0, 0),
        "Restoring v5 directly from the same words is deterministic.");

    Console.WriteLine("Canopy policy registry: v4-v7 derivation, single-leaf and dual-hybrid trees, mixed-policy signing, explicit spend paths, rotation change routing, and PSBTs passed.");
    return new
    {
        id, addresses, activeAfterRecovery = "v5", recoveryV5Address,
        mixedTransaction = mixedTx.ToHex(),
        mixedPrevouts = mixedPrevouts.Select(prevout => Convert.ToHexStringLower(prevout.ToBytes())).ToArray(),
        v5Transaction = v5Tx.ToHex(),
        v5Prevout = Convert.ToHexStringLower(funding.Outputs[1].ToBytes()),
        v7Transaction = v7Tx.ToHex(),
        v7Prevout = Convert.ToHexStringLower(funding.Outputs[3].ToBytes())
    };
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
    bool exactInputs = false, string? changePolicy = null) =>
    Call(new { op, address, amount, mode, coins, psbt, exactInputs, rate = 2, changeIndex = 1, changePolicy });
static bool VerifyInputs(Transaction transaction, TxOut[] prevouts,
    ScriptVerify flags = WalletApi.LegacyValidationFlags)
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

internal sealed record Funding(string txid, uint vout, long value, uint branch, uint index, string? raw, string? policy = null);
