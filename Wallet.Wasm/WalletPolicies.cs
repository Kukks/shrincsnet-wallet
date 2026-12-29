using NBitcoin;
using NBitcoin.Crypto;

namespace Wallet.Wasm;

internal sealed record WalletLeafPolicy(string Mode, string Name, string[] Signers, bool SeparateKeys = false)
{
    internal static readonly WalletLeafPolicy[] Leaves =
    [
        new("schnorr", "Schnorr", ["schnorr"]),
        new("p521", "P-521", ["p521"]),
        new("shrincs", "SHRINCS", ["shrincs"]),
        new("schnorr-p521-shrincs", "Schnorr + P-521 + SHRINCS", ["shrincs", "p521", "schnorr"], true)
    ];

    public static WalletLeafPolicy Resolve(string mode) =>
        Leaves.FirstOrDefault(leaf => leaf.Mode == mode)
        ?? throw new WalletInputException("Choose Schnorr, P-521, SHRINCS or all three signatures.");

    public int[] SignatureSizes(int shrincsSize) => Signers.Select(signer => signer switch
    {
        "schnorr" => 64,
        "p521" => P521PublicKey.SignatureSize,
        "shrincs" => shrincsSize,
        _ => throw new InvalidOperationException("Unsupported signer.")
    }).ToArray();

    public TapScript Script(WalletLeafKeys keys)
    {
        var bytes = new List<byte>();
        for (int i = Signers.Length - 1; i >= 0; i--)
        {
            var key = Signers[i] switch
            {
                "schnorr" => keys.Schnorr.ToBytes(),
                "p521" => keys.P521.ToBytes(),
                "shrincs" => keys.Shrincs.ToBytes(),
                _ => throw new InvalidOperationException("Unsupported signer.")
            };
            bytes.Add((byte)key.Length);
            bytes.AddRange(key);
            bytes.Add((byte)(i == 0 ? OpcodeType.OP_CHECKSIG : OpcodeType.OP_CHECKSIGVERIFY));
        }
        return new TapScript(new Script(bytes.ToArray()), TapLeafVersion.C2);
    }
}
