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
VerifyRecoveryProfile(Words);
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
if (args.Length != 0)
    File.WriteAllText(args.Single(), JsonSerializer.Serialize(new { words = Words, id, firstReceive = Addresses(0, 0, 1)[0], receive, change, address, coins = new[] { a, b, c }, vectors }));

static JsonElement Call(object request)
{
    using var document = JsonDocument.Parse(WalletApi.Invoke(JsonSerializer.Serialize(request)));
    return document.RootElement.Clone();
}

static bool Ok(JsonElement result) => result.GetProperty("ok").GetBoolean();

static void VerifyRecoveryProfile(string words)
{
    using var stream = typeof(Funding).Assembly.GetManifestResourceStream("Canopy.RecoveryV1Vectors.json")!;
    using var vectors = JsonDocument.Parse(stream);
    JsonElement fixture = vectors.RootElement;
    Require(fixture.GetProperty("mnemonic").GetString() == words, "The recovery vectors use the public BIP39 fixture.");
    foreach (var output in fixture.GetProperty("outputs").EnumerateArray())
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
    Console.WriteLine("Canopy v1 recovery vectors match the two paths, leaf scripts, roots and addresses.");

    static void Check(JsonElement actual, string field, JsonElement expected, string vectorField) =>
        Require(actual.GetProperty(field).GetString() == expected.GetProperty(vectorField).GetString(),
            $"The recovery profile changed {vectorField}.");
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
