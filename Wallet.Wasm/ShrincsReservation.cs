using NBitcoin;
using NBitcoin.Crypto;

namespace Wallet.Wasm;

internal sealed class ShrincsReservation : IShrincsState
{
    internal const int TreeDepth = 31;
    internal const int LeafCount = TreeDepth + 1;
    internal static readonly int MaxSignatureSize = ShrincsTransactionSignature.StatefulSize(TreeDepth, TapLeafVersion.C2);
    private readonly ShrincsPublicKey publicKey;
    private int reserved;

    internal ShrincsReservation(ShrincsPublicKey publicKey, int reserved)
    {
        this.publicKey = publicKey;
        this.reserved = reserved;
    }

    int? IShrincsState.ReserveLeaf(ShrincsPublicKey key, int leafCount)
    {
        int counter = Interlocked.Exchange(ref reserved, -1);
        if (counter < 0 || !publicKey.Equals(key) || leafCount != LeafCount)
            throw new WalletInputException("Invalid or consumed SHRINCS reservation.");
        return counter;
    }

    internal static bool TryCompact(byte[] signature, out (byte Height, ulong Index) leaf)
    {
        if (signature.Length <= MaxSignatureSize &&
            ShrincsTransactionSignature.TryParse(signature, TapLeafVersion.C2, out var parsed) &&
            parsed.SigHash == TaprootSigHash.Default && parsed.StatefulLeaf is { } location)
        {
            leaf = location;
            return true;
        }
        leaf = default;
        return false;
    }
}
