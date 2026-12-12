using System.Buffers.Binary;
using System.Security.Cryptography;
using NBitcoin;
using NBitcoin.Crypto;

namespace Wallet.Wasm;

internal sealed class SignetKeys : IDisposable
{
    internal const uint MaxIndex = 0x7fffffff;
    private static readonly uint[] AccountPath = [1212433201, 1, 2, 1850];
    private readonly byte[] seed;
    private readonly ExtKey account;
    private readonly ExtPubKey[] branches;
    private readonly ShrincsPublicKey?[] pq = new ShrincsPublicKey?[2];

    public SignetKeys(Mnemonic mnemonic)
    {
        seed = mnemonic.DeriveSeed();
        var key = ExtKey.CreateFromSeed(seed);
        try
        {
            foreach (uint index in AccountPath)
            {
                var parent = key;
                key = parent.Derive(index | 0x80000000u);
                parent.PrivateKey.Dispose();
            }
            account = key;
            var accountPublic = key.Neuter();
            branches = [accountPublic.Derive(0u), accountPublic.Derive(1u)];
            Id = Convert.ToHexStringLower(SHA256.HashData(accountPublic.ToBytes())[..16]);
        }
        catch
        {
            key.PrivateKey.Dispose();
            CryptographicOperations.ZeroMemory(seed);
            throw;
        }
    }

    public string Id { get; }

    internal static void Validate(uint branch, uint index)
    {
        if (branch > 1 || index > MaxIndex)
            throw new WalletInputException("Address derivation is outside the wallet's receive and change branches.");
    }

    public WalletOutput Output(uint branch, uint index)
    {
        Validate(branch, index);
        if (pq[branch] is null)
        {
            using var privateKey = Shrincs(branch);
            pq[branch] = privateKey.PubKey;
        }
        return new WalletOutput(branches[branch].Derive(index), pq[branch]!);
    }

    public Key Schnorr(uint branch, uint index)
    {
        Validate(branch, index);
        var parent = account.Derive(branch);
        using var parentKey = parent.PrivateKey;
        return parent.Derive(index).PrivateKey;
    }

    public ShrincsPrivateKey Shrincs(uint branch)
    {
        Validate(branch, 0);
        Span<byte> node = stackalloc byte[64];
        Span<byte> input = stackalloc byte[37];
        Span<byte> output = stackalloc byte[64];
        input[0] = 0;
        try
        {
            HMACSHA512.HashData("Bitcoin SHRINCS seed"u8, seed, node);
            foreach (uint index in AccountPath)
                DeriveHardened(index, node, input, output);
            DeriveHardened(branch, node, input, output);
            DeriveHardened(0, node, input, output);
            HMACSHA512.HashData("Bitcoin SHRINCS keygen"u8, node[..32], output);
            return ShrincsPrivateKey.FromSeed(output[..ShrincsPrivateKey.SeedSize], ShrincsTreeShape.Unbalanced, depth: 31);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(node);
            CryptographicOperations.ZeroMemory(input);
            CryptographicOperations.ZeroMemory(output);
        }
    }

    private static void DeriveHardened(uint index, Span<byte> node, Span<byte> input, Span<byte> output)
    {
        node[..32].CopyTo(input[1..]);
        BinaryPrimitives.WriteUInt32BigEndian(input[33..], index | 0x80000000u);
        HMACSHA512.HashData(node[32..], input, output);
        output.CopyTo(node);
    }

    public void Dispose()
    {
        account.PrivateKey.Dispose();
        CryptographicOperations.ZeroMemory(seed);
    }
}

internal sealed class WalletOutput
{
    private static ReadOnlySpan<byte> Context => "bitcoin/tapscript"u8;
    private readonly TaprootInternalPubKey schnorr;
    private readonly ShrincsPublicKey shrincs;
    private readonly TapScript normalLeaf, pqLeaf;
    private readonly byte[] root;

    public WalletOutput(ExtPubKey child, ShrincsPublicKey pq)
    {
        schnorr = child.PubKey.TaprootInternalKey;
        shrincs = pq;
        normalLeaf = new TapScript(new Script([32, .. schnorr.ToBytes(), (byte)OpcodeType.OP_CHECKSIG]), TapLeafVersion.C0);
        pqLeaf = new TapScript(new Script([32, .. SHA256.HashData(child.ChainCode), (byte)OpcodeType.OP_DROP,
            ShrincsPublicKey.Size, .. pq.ToBytes(), 0xd2]), TapLeafVersion.C0);
        byte[] left = normalLeaf.LeafHash.ToBytes();
        byte[] right = pqLeaf.LeafHash.ToBytes();
        if (left.AsSpan().SequenceCompareTo(right) > 0)
            (left, right) = (right, left);
        using var hash = new HashStream { SingleSHA256 = true };
        hash.InitializeTagged("TapBranch");
        hash.Write(left);
        hash.Write(right);
        root = hash.GetHash().ToBytes();
    }

    public Script ScriptPubKey => new([0x52, 0x20, .. root]);
    public string Address => Bitcoin.Instance.Shrincsnet.GetBech32Encoder(Bech32Type.TAPROOT_ADDRESS, true)!.Encode(2, root);

    public WitScript Witness(byte[] signature, bool usePq)
    {
        byte[] control = [0xc1, .. (usePq ? normalLeaf : pqLeaf).LeafHash.ToBytes()];
        return new WitScript(new[] { signature, (usePq ? pqLeaf : normalLeaf).Script.ToBytes(), control });
    }

    public byte[] SignSchnorr(Transaction tx, TaprootReadyPrecomputedTransactionData data, int index, Key key)
    {
        uint256 message = tx.GetSignatureHashTaproot(data, new TaprootExecutionData(index, normalLeaf.LeafHash));
        byte[] signature = key.SignTaprootScriptSpend(message).ToBytes();
        if (signature.Length != 64 || !TaprootSignature.TryParse(signature, out var parsed) ||
            !schnorr.AsTaprootPubKey().VerifySignature(message, parsed.SchnorrSignature))
            throw new CryptographicException("Schnorr self-verification failed.");
        return signature;
    }

    public byte[] SignShrincs(Transaction tx, TaprootReadyPrecomputedTransactionData data, int index, ShrincsPrivateKey key)
    {
        byte[] message = ShrincsMessage(tx, data, index);
        byte[] signature = key.Sign(message, Context);
        if (signature.Length != ShrincsPublicKey.StatelessSignatureSize || !shrincs.Verify(message, signature, Context))
            throw new CryptographicException("SHRINCS self-verification failed.");
        return signature;
    }

    private byte[] ShrincsMessage(Transaction tx, TaprootReadyPrecomputedTransactionData data, int index)
    {
        using var hash = new HashStream { SingleSHA256 = true };
        hash.InitializeTagged("TapSighash");
        var stream = new BitcoinStream(hash, true);
        hash.WriteByte(0); // Epoch
        hash.WriteByte(0); // SIGHASH_DEFAULT
        stream.ReadWrite(tx.Version);
        stream.ReadWrite(tx.LockTime.Value);
        stream.ReadWrite(data.HashPrevoutsSingle);
        stream.ReadWrite(data.HashAmountsSingle);
        stream.ReadWrite(data.HashScriptsSingle);
        stream.ReadWrite(data.HashSequenceSingle);
        stream.ReadWrite(data.HashOutputsSingle);
        hash.WriteByte(2); // Script path, no annex
        stream.ReadWrite((uint)index);
        stream.ReadWrite(pqLeaf.LeafHash);
        hash.WriteByte(3); // SHRINCS key version
        stream.ReadWrite(uint.MaxValue);
        return hash.GetHash().ToBytes();
    }
}
