using System.Security.Cryptography;
using System.Text.Json;
using NBitcoin;

internal static class HashstoneVectors
{
    internal static async Task Verify()
    {
        using var client = new HttpClient();
        await Check(client, "671fbe665158357c942cd202cb410f351c672d3a",
            "e95ab161ba9947f15cfe127ff19bd408a40b03d63850fe846b39f1a9961c64a3", false);
        await Check(client, "8d59a4c3c6c27efced5787d1cfd1ecf293539473",
            "d65614c00c2aa321d211c12dec489df85a81a50c908e3627d5cba26cababcb62", true);
    }

    private static async Task Check(HttpClient client, string commit, string digest, bool draft)
    {
        var url = $"https://raw.githubusercontent.com/bitcoin-hashstone/bips/{commit}/bip-tapscript-c2/test-vectors.json";
        var data = await client.GetByteArrayAsync(url);
        if (Convert.ToHexStringLower(SHA256.HashData(data)) != digest)
            throw new InvalidDataException($"Unexpected C2 vectors at {commit}.");
        using var vectors = JsonDocument.Parse(data);
        int accepted = 0, rejected = 0;
        foreach (var entry in vectors.RootElement.EnumerateArray())
        {
            var tx = Transaction.Parse(entry.GetProperty("tx").GetString()!, Network.RegTest);
            var prevouts = entry.GetProperty("prevouts").EnumerateArray().Select(hex =>
            {
                var output = new TxOut();
                output.FromBytes(Convert.FromHexString(hex.GetString()!));
                return output;
            }).ToArray();
            int index = entry.GetProperty("index").GetInt32();
            bool success = entry.TryGetProperty("success", out var spend);
            if (!success)
                spend = entry.GetProperty("failure");
            tx.Inputs[index].ScriptSig = new Script(Convert.FromHexString(spend.GetProperty("scriptSig").GetString()!));
            tx.Inputs[index].WitScript = new WitScript(spend.GetProperty("witness").EnumerateArray()
                .Select(hex => Convert.FromHexString(hex.GetString()!)));
            var validator = tx.CreateValidator(prevouts);
            var flags = ScriptVerify.P2SH | ScriptVerify.DerSig | ScriptVerify.CheckLockTimeVerify |
                ScriptVerify.CheckSequenceVerify | ScriptVerify.Witness | ScriptVerify.NullDummy | ScriptVerify.Taproot;
            if (entry.GetProperty("flags").GetString()!.Contains("TAPSCRIPT_C2"))
            {
                flags |= ScriptVerify.P2MR | ScriptVerify.TapscriptC2;
                if (draft)
                    flags |= ScriptVerify.TapscriptC2DraftWeights;
            }
            validator.ScriptVerify = flags;
            var error = validator.ValidateInput(index).Error;
            if ((error is null) != success)
                throw new InvalidDataException($"{commit} {entry.GetProperty("comment")}: {error?.ToString() ?? "unexpected success"}");
            if (success) accepted++;
            else rejected++;
        }
        Console.WriteLine($"C2 {commit[..7]} passed. {accepted} accepted and {rejected} rejected.");
    }
}
