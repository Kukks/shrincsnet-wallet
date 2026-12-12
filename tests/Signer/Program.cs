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
string[] receive = Addresses(0, 10, 2);
string[] change = Addresses(1, 0, 2);
Require(receive[0] == "tb1zfq503eduzpnuzw3d4sqj8wagfaxq22hju9gxlssp6za4ej7z7q7qupy0yc",
    "The expected receive address is stable.");
Require(receive.Concat(change).All(a => a.StartsWith("tb1z")) && receive.Concat(change).Distinct().Count() == 4,
    "Receive and change addresses must be distinct witness v2.");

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
    Console.WriteLine($"{mode}: three inputs, {vsize} vB, {vsize * 2} sats fee.");
    var prevouts = parsed.Inputs.Select(input =>
        Convert.ToHexStringLower((input.PrevOut.Hash == tx.GetHash() ? tx : txB).Outputs[input.PrevOut.N].ToBytes())).ToArray();
    vectors.Add(new { mode, transaction = parsed.ToHex(), prevouts });
}

var max = Payment("sign", address, 0, "schnorr", [a, b]);
Require(Ok(max) && max.GetProperty("change").GetInt64() == 0 &&
    max.GetProperty("amount").GetInt64() + max.GetProperty("fee").GetInt64() == 100_000, "Send max spends all selected coins.");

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
static string[] Addresses(int branch, int start, int count) =>
    Call(new { op = "addresses", branch, start, count }).GetProperty("addresses").EnumerateArray().Select(a => a.GetString()!).ToArray();
static JsonElement Payment(string op, string address, long amount, string mode, Funding[] coins) =>
    Call(new { op, address, amount, mode, coins, rate = 2, changeIndex = 1 });
static void Require(bool expected, string message)
{
    if (!expected)
        throw new InvalidOperationException(message);
}

internal sealed record Funding(string txid, uint vout, long value, uint branch, uint index, string? raw);
