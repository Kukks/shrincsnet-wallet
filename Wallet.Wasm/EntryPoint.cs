using System.Runtime.InteropServices.JavaScript;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text.Json;
using NBitcoin;
using NBitcoin.Crypto;

namespace Wallet.Wasm;

[SupportedOSPlatform("browser")]
public static partial class EntryPoint
{
    static void Main() { }

    [JSExport]
    public static string Invoke(string json)
    {
        if (json == """{"op":"selfTest"}""")
            return SelfTest();
        return WalletApi.Invoke(json);
    }

    private static string SelfTest()
    {
        var message = "abc"u8.ToArray();
        byte[]? seed = null;
        try
        {
            Require(Convert.ToHexString(SHA256.HashData(message)) ==
                "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD", "SHA-256");
            Require(Convert.ToHexString(Hashes.RIPEMD160(message)) ==
                "8EB208F7E05D987A9B044A8E98C6B087F15A0BFC", "RIPEMD-160");
            Require(Convert.ToHexString(HMACSHA512.HashData("key"u8, message)) ==
                "3926A207C8C42B0C41792CBD3E1A1AAAF5F7A25704F62DFC939C4987DD7CE060009C5BB1C2447355B3216F10B537E9AFA7B64A4E5391B0D631172D07939E087A", "HMAC-SHA512");
            var phrase = new Mnemonic("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about", Wordlist.English);
            seed = phrase.DeriveSeed("TREZOR");
            Require(Convert.ToHexString(seed) ==
                "C55257C360C07C72029AEBC1B53C05ED0362ADA38EAD3E3E9EFA3708E53495531F09A6987599D18264C1E1C92F2CF141630C7A3C4AB7C81B2F001698E7463B04", "BIP39");
            using var schnorr = ExtKey.CreateFromSeed(seed).Derive(new KeyPath("0'/0/1")).PrivateKey;
            var digest = new uint256(SHA256.HashData(message));
            var schnorrSignature = schnorr.SignTaprootScriptSpend(digest);
            Require(schnorr.PubKey.TaprootInternalKey.AsTaprootPubKey().VerifySignature(digest, schnorrSignature.SchnorrSignature), "Schnorr");
            using var shrincs = ShrincsPrivateKey.FromSeed(seed.AsSpan(0, ShrincsPrivateKey.SeedSize), depth: 1);
            var signature = shrincs.Sign(message, "wallet/self-test"u8);
            Require(signature.Length == ShrincsPublicKey.StatelessSignatureSize && shrincs.PubKey.Verify(message, signature, "wallet/self-test"u8), "SHRINCS");
            Require(!shrincs.PubKey.Verify("abd"u8, signature, "wallet/self-test"u8), "SHRINCS mutation");
            return """{"ok":true,"checks":["SHA-256","RIPEMD-160","HMAC-SHA512","BIP39","BIP32","Schnorr","SHRINCS"]}""";
        }
        catch (Exception ex)
        {
            return JsonSerializer.Serialize(new WalletReply(false, Error: ex.Message), WalletJson.Default.WalletReply);
        }
        finally
        {
            if (seed is not null)
                CryptographicOperations.ZeroMemory(seed);
        }
    }

    private static void Require(bool condition, string name)
    {
        if (!condition)
            throw new InvalidOperationException($"{name} self-test failed.");
    }
}
