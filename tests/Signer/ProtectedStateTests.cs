using System.Security.Cryptography;
using System.Text.Json;
using Canopy.Signer;
using NBitcoin;
using NBitcoin.Crypto;
using Tpm2Lib;
using Wallet.Wasm;

internal static class ProtectedStateTests
{
    internal static void Run()
    {
        WithDirectory(root =>
        {
            var anchor = new TestAnchor();
            var path = Path.Combine(root, "active");
            var words = ProtectedState.Create(path, anchor);
            var original = File.ReadAllBytes(path);
            using var keys = new SignetKeys(words);
            using var key = keys.Shrincs(0, 0);
            using var other = keys.Shrincs(0, 0, true);
            Reject<IOException>(() => ProtectedState.Create(path, new TestAnchor()));
            string second = Path.Combine(root, "second");
            Reject<InvalidOperationException>(() => ProtectedState.Create(second, anchor));
            Check(!File.Exists(second));
            Reject<CryptographicException>(() => ProtectedState.Open(path, anchor, new Mnemonic(Wordlist.English, WordCount.Twelve)));
            Reject<InvalidOperationException>(() => ProtectedState.Open(path, new TestAnchor(), words));
            Reject<FileNotFoundException>(() => ProtectedState.Open(Path.Combine(root, "missing"), anchor, words));
            using (var state = ProtectedState.Open(path, anchor, words))
            {
                Reject<IOException>(() => ProtectedState.Open(path, anchor, words));
                var leaves = new int?[8];
                Parallel.For(0, leaves.Length, i => leaves[i] = state.ReserveLeaf(key.PubKey, 32));
                Check(leaves.Order().SequenceEqual(Enumerable.Range(0, leaves.Length).Cast<int?>()));
                Check(state.ReserveLeaf(other.PubKey, 32) == 0);
            }
            string stale = Path.Combine(root, "stale");
            File.WriteAllBytes(stale, original);
            Reject<InvalidOperationException>(() => ProtectedState.Open(stale, anchor, words));
            var changed = File.ReadAllBytes(path);
            changed[^1] ^= 1;
            string corrupt = Path.Combine(root, "corrupt");
            File.WriteAllBytes(corrupt, changed);
            Reject<InvalidOperationException>(() => ProtectedState.Open(corrupt, anchor, words));
            using (var state = ProtectedState.Open(path, anchor, words))
            {
                for (int i = 8; i < 32; i++) Check(state.ReserveLeaf(key.PubKey, 32) == i);
                Check(state.ReserveLeaf(key.PubKey, 32) is null);
            }
            using (var state = ProtectedState.Open(path, anchor, words))
                Check(state.ReserveLeaf(key.PubKey, 32) is null);
            using (var state = ProtectedState.Open(path, anchor, words))
            {
                anchor.Interrupt = true;
                Reject<IOException>(() => state.ReserveLeaf(other.PubKey, 32));
                Reject<InvalidOperationException>(() => state.ReserveLeaf(other.PubKey, 32));
            }
            Reject<InvalidOperationException>(() => ProtectedState.Open(path, anchor, words));
        });
        Console.WriteLine("Passed state enrollment, file locking, parallel allocation, rollback, corruption, interruption and exhaustion.");
    }

    internal static void Simulator(int port)
    {
        const uint index = 0x01504843;
        byte[] auth = RandomNumberGenerator.GetBytes(32);
        using var device = new TcpTpmDevice("127.0.0.1", port, stopTpm: true);
        device.Connect();
        device.PowerCycle();
        using var tpm = new Tpm2(device);
        tpm.Startup(Su.Clear);
        tpm.NvDefineSpace(TpmRh.Owner, auth, new NvPublic(new TpmHandle(index + 1), TpmAlgId.Sha256,
            TpmAnchor.Attributes | NvAttr.Orderly, null, 32));
        Reject<InvalidOperationException>(() => new TpmAnchor(tpm, index + 1, auth));
        tpm.NvDefineSpace(TpmRh.Owner, auth, new NvPublic(new TpmHandle(index), TpmAlgId.Sha256, TpmAnchor.Attributes, null, 32));
        WithDirectory(root =>
        {
            string path = Path.Combine(root, "state");
            byte[] copy = auth.ToArray();
            var enrollment = new TpmAnchor(tpm, index, copy);
            CryptographicOperations.ZeroMemory(copy);
            var words = ProtectedState.Create(path, enrollment);
            using var keys = new SignetKeys(words);
            var backup = Path.Combine(root, "backup");
            File.Copy(path, backup);
            var request = Request(keys, words);
            var review = WalletApi.OfflinePayment(keys, request);
            Check(review.Fee == 978 && review.Vsize == 489);
            for (int i = 0; i < 2; i++)
            {
                tpm.Shutdown(Su.Clear);
                device.PowerCycle();
                tpm.Startup(Su.Clear);
                var anchor = new TpmAnchor(tpm, index, auth);
                if (i > 0) Reject<InvalidOperationException>(() => ProtectedState.Open(backup, anchor, words));
                using var state = ProtectedState.Open(path, anchor, words);
                using var restored = new SignetKeys(words);
                var signed = WalletApi.OfflinePayment(restored, request, state);
                Check(signed.Fee == review.Fee && signed.Vsize == 368 + 4 * i);
                var tx = Transaction.Parse(signed.Hex!, Bitcoin.Instance.Shrincsnet);
                var signature = ShrincsTransactionSignature.Parse(tx.Inputs[0].WitScript.GetUnsafePush(0), TapLeafVersion.C2);
                Check(signature.StatefulLeaf == ((byte)(254 - i), 1UL));
                var payment = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(request)!;
                payment["op"] = JsonSerializer.SerializeToElement("importPsbt");
                payment["psbt"] = JsonSerializer.SerializeToElement(signed.Psbt);
                using var result = JsonDocument.Parse(WalletApi.Invoke(JsonSerializer.Serialize(payment)));
                Check(result.RootElement.GetProperty("hex").GetString() == signed.Hex);
            }
        });
        Console.WriteLine("TPM simulator passed enrollment, two power cycles, stale file refusal, two distinct compact leaves and PSBT import.");
    }

    private static JsonElement Request(SignetKeys keys, Mnemonic words)
    {
        using var restored = JsonDocument.Parse(WalletApi.Invoke(JsonSerializer.Serialize(new { op = "restore", words = words.ToString() })));
        Check(restored.RootElement.GetProperty("ok").GetBoolean());
        var funding = Bitcoin.Instance.Shrincsnet.CreateTransaction();
        funding.Inputs.Add(new OutPoint(uint256.One, 1));
        funding.Outputs.Add(Money.Satoshis(120_000), keys.Output(0, 0).ScriptPubKey);
        var request = new
        {
            op = "exportPsbt", format = "canopy-792cf696/1", mode = "schnorr-p521-shrincs",
            address = "tb1q9hvdmfm5skv8ptry2s0sdlewtqc78u22yl3t78", amount = 25_000, rate = 2,
            coins = new[] { new Funding(funding.GetHash().ToString(), 0, 120_000, 0, 0, funding.ToHex()) },
            changeIndex = 0, stateful = true, exactInputs = true
        };
        using var result = JsonDocument.Parse(WalletApi.Invoke(JsonSerializer.Serialize(request)));
        var payment = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(JsonSerializer.Serialize(request))!;
        payment.Remove("op");
        payment["psbt"] = result.RootElement.GetProperty("psbt");
        return JsonSerializer.SerializeToElement(payment);
    }

    private static void WithDirectory(Action<string> run)
    {
        var temp = Directory.CreateTempSubdirectory("canopy-test-");
        try { run(temp.FullName); }
        finally { temp.Delete(true); }
    }

    private static void Check(bool value)
    {
        if (!value) throw new InvalidOperationException("Protected signer check failed.");
    }

    private static void Reject<T>(Action action) where T : Exception
    {
        try { action(); }
        catch (T) { return; }
        throw new InvalidOperationException("Expected " + typeof(T).Name);
    }

    private sealed class TestAnchor : IStateAnchor
    {
        private byte[]? current;
        public bool Interrupt { get; set; }
        public byte[]? Read() => current;

        public void Extend(byte[] digest)
        {
            current = SHA256.HashData([.. current ?? new byte[32], .. digest]);
            if (Interrupt) throw new IOException("Simulated interruption after the protected write.");
        }
    }
}
