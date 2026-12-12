using System.Buffers.Binary;
using System.Globalization;
using System.Security.Cryptography;
using NBitcoin;
using NBitcoin.Crypto;

namespace Wallet.Wasm;

internal sealed class SignetKeys : IDisposable
{
    internal const uint MaxIndex = 0x7fffffff;
    internal const string RecoveryProfile = "Canopy v1";
    private static readonly uint[] AccountPath = [1212433201, 1, 2, 1850];
    private const uint ShrincsSlot = 0;
    private static readonly string AccountPathText = "m/" +
        string.Join("/", AccountPath.Select(step => step.ToString(CultureInfo.InvariantCulture) + "'"));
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

    internal static WalletDerivationView DescribePaths(uint branch, uint index) => new(RecoveryProfile,
        FormattableString.Invariant($"{AccountPathText}/{branch}/{index}"),
        FormattableString.Invariant($"{AccountPathText}/{branch}'/{ShrincsSlot}'"));

    internal static void Validate(uint branch, uint index)
    {
        if (branch > 1 || index > MaxIndex)
            throw new WalletInputException("Address derivation is outside the wallet's receive and change branches.");
    }

    public WalletOutput Output(uint branch, uint index)
    {
        Validate(branch, index);
        return new WalletOutput(branches[branch].Derive(index), ShrincsPublic(branch));
    }

    public string WatchDescriptor(uint branch) =>
        HashcoverDescriptor.CreateTaggedWallet(branches[branch], ShrincsPublic(branch), Bitcoin.Instance.Shrincsnet).ToString();

    private ShrincsPublicKey ShrincsPublic(uint branch)
    {
        if (pq[branch] is null)
        {
            using var privateKey = Shrincs(branch);
            pq[branch] = privateKey.PubKey;
        }
        return pq[branch]!;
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
            DeriveHardened(ShrincsSlot, node, input, output);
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
    private readonly P2MRSpendInfo spendInfo;
    private readonly TapScript normalLeaf, pqLeaf;

    public WalletOutput(ExtPubKey child, ShrincsPublicKey pq)
    {
        SchnorrKey = child.PubKey.TaprootInternalKey;
        ShrincsKey = pq;
        normalLeaf = new TapScript(new Script([32, .. SchnorrKey.ToBytes(), (byte)OpcodeType.OP_CHECKSIG]), TapLeafVersion.C0);
        pqLeaf = new TapScript(new Script([32, .. SHA256.HashData(child.ChainCode), (byte)OpcodeType.OP_DROP,
            ShrincsPublicKey.Size, .. pq.ToBytes(), (byte)OpcodeType.OP_CHECKSHRINCS]), TapLeafVersion.C0);
        spendInfo = P2MRSpendInfo.Combine(P2MRSpendInfo.FromLeaf(normalLeaf), P2MRSpendInfo.FromLeaf(pqLeaf));
    }

    public TaprootInternalPubKey SchnorrKey { get; }
    public ShrincsPublicKey ShrincsKey { get; }
    public Script ScriptPubKey => spendInfo.ScriptPubKey;
    public string Address => spendInfo.GetAddress(Bitcoin.Instance.Shrincsnet).ToString();

    public WalletReply DescribeTree(uint branch, uint index) =>
        new(true, Address: Address, Branch: branch, Index: index, Root: WalletInspection.Hex(spendInfo.MerkleRoot.ToBytes()),
            ScriptPubKey: ScriptPubKey.ToHex(), Leaves:
            [
                WalletInspection.DescribeLeaf(normalLeaf, spendInfo.GetControlBlock(normalLeaf).ToBytes(), "Schnorr"),
                WalletInspection.DescribeLeaf(pqLeaf, spendInfo.GetControlBlock(pqLeaf).ToBytes(), "SHRINCS")
            ], Derivation: SignetKeys.DescribePaths(branch, index));

    public HashcoverSpendPath GetSpendPath(bool usePq)
    {
        TapScript leaf = usePq ? pqLeaf : normalLeaf;
        return HashcoverSpendPath.FromP2MR(leaf, spendInfo.GetControlBlock(leaf));
    }
}

internal sealed record WalletDerivationView(string Profile, string SchnorrPath, string ShrincsPath);
