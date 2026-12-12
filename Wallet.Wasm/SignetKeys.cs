using System.Buffers.Binary;
using System.Globalization;
using System.Security.Cryptography;
using NBitcoin;
using NBitcoin.Crypto;

namespace Wallet.Wasm;

internal sealed class SignetKeys : IDisposable
{
    internal const uint MaxIndex = 0x7fffffff;
    internal const int WatchLimit = 500;
    internal const string LegacyProfile = "v1";
    internal const string PerAddressProfile = "v2";
    internal const string HybridProfile = "v3";
    private const int CacheTagSize = 32;
    private static readonly uint[] LegacyAccountPath = [1212433201, 1, 2, 1850];
    private static readonly uint[] PerAddressAccountPath = [1212433201, 1, 0, 1850];
    private static readonly uint[] ShrincsAccountPath = [360, 1, 1850];
    private static readonly uint[] NormalV3AccountPath = [1212433201, 1, 0, 1851];
    private static readonly uint[] HybridSchnorrAccountPath = [1212433201, 1, 1, 1851];
    private static readonly uint[] HybridShrincsAccountPath = [360, 1, 1851];
    private static readonly string LegacyAccountPathText = FormatPath(LegacyAccountPath);
    private static readonly string PerAddressAccountPathText = FormatPath(PerAddressAccountPath);
    private static readonly string ShrincsAccountPathText = FormatPath(ShrincsAccountPath);
    private static readonly string NormalV3AccountPathText = FormatPath(NormalV3AccountPath);
    private static readonly string HybridSchnorrAccountPathText = FormatPath(HybridSchnorrAccountPath);
    private static readonly string HybridShrincsAccountPathText = FormatPath(HybridShrincsAccountPath);
    private readonly byte[] seed;
    private readonly ExtKey account;
    private readonly ExtKey? hybridAccount;
    private readonly ExtPubKey[] branches;
    private readonly ExtPubKey[]? hybridBranches;
    private readonly Dictionary<(uint Branch, uint Index), ShrincsPublicKey> pq = new();

    public SignetKeys(Mnemonic mnemonic, string profile = LegacyProfile)
    {
        var path = profile switch
        {
            LegacyProfile => LegacyAccountPath,
            PerAddressProfile => PerAddressAccountPath,
            HybridProfile => NormalV3AccountPath,
            _ => throw new WalletInputException("Choose a supported Canopy recovery profile.")
        };
        Profile = profile;
        seed = mnemonic.DeriveSeed();
        try
        {
            account = DeriveAccount(path);
            var accountPublic = account.Neuter();
            branches = [accountPublic.Derive(0u), accountPublic.Derive(1u)];
            if (IsHybrid)
            {
                hybridAccount = DeriveAccount(HybridSchnorrAccountPath);
                var hybridPublic = hybridAccount.Neuter();
                hybridBranches = [hybridPublic.Derive(0u), hybridPublic.Derive(1u)];
            }
            Id = Convert.ToHexStringLower(SHA256.HashData(accountPublic.ToBytes())[..16]);
        }
        catch
        {
            account?.PrivateKey.Dispose();
            hybridAccount?.PrivateKey.Dispose();
            CryptographicOperations.ZeroMemory(seed);
            throw;
        }
    }

    private ExtKey DeriveAccount(uint[] path)
    {
        var key = ExtKey.CreateFromSeed(seed);
        try
        {
            foreach (uint index in path)
            {
                using var parent = key.PrivateKey;
                key = key.Derive(index | 0x80000000u);
            }
            return key;
        }
        catch
        {
            key.PrivateKey.Dispose();
            throw;
        }
    }

    public string Id { get; }
    public string Profile { get; }
    internal bool IsLegacy => Profile == LegacyProfile;
    internal bool IsHybrid => Profile == HybridProfile;

    private static string FormatPath(uint[] path) =>
        "m/" + string.Join("/", path.Select(step => step.ToString(CultureInfo.InvariantCulture) + "'"));

    internal WalletDerivationView DescribePaths(uint branch, uint index) => Profile switch
    {
        LegacyProfile => new("Canopy v1", FormattableString.Invariant($"{LegacyAccountPathText}/{branch}/{index}"),
            FormattableString.Invariant($"{LegacyAccountPathText}/{branch}'/0'")),
        HybridProfile => new("Canopy v3", FormattableString.Invariant($"{NormalV3AccountPathText}/{branch}/{index}"),
            FormattableString.Invariant($"{HybridShrincsAccountPathText}/{branch}'/{index}'"),
            FormattableString.Invariant($"{HybridSchnorrAccountPathText}/{branch}/{index}")),
        _ => new("Canopy v2", FormattableString.Invariant($"{PerAddressAccountPathText}/{branch}/{index}"),
            FormattableString.Invariant($"{ShrincsAccountPathText}/{branch}'/{index}'"))
    };

    internal static void Validate(uint branch, uint index)
    {
        if (branch > 1 || index > MaxIndex)
            throw new WalletInputException("Address derivation is outside the wallet's receive and change branches.");
    }

    public WalletOutput Output(uint branch, uint index)
    {
        Validate(branch, index);
        return new WalletOutput(branches[branch].Derive(index), ShrincsPublic(branch, index), IsLegacy,
            hybridBranches?[branch].Derive(index).PubKey.TaprootInternalKey);
    }

    public string WatchDescriptor(uint branch, int count = 20)
    {
        Validate(branch, 0);
        var network = Bitcoin.Instance.Shrincsnet;
        if (IsLegacy)
            return HashcoverDescriptor.CreateTaggedWallet(branches[branch], ShrincsPublic(branch, 0), network).ToString();
        if (count < 1 || count > WatchLimit)
            throw new WalletInputException("Export between 1 and 500 watch-only addresses per branch.");

        var descriptors = new string[count];
        for (int i = 0; i < count; i++)
            descriptors[i] = Output(branch, (uint)i).WatchDescriptor();
        return string.Join('\n', descriptors);
    }

    private ShrincsPublicKey ShrincsPublic(uint branch, uint index)
    {
        uint slot = IsLegacy ? 0 : index;
        if (pq.TryGetValue((branch, slot), out var publicKey))
            return publicKey;
        using var privateKey = Shrincs(branch, slot);
        publicKey = privateKey.PubKey;
        if (slot < WatchLimit)
            pq.Add((branch, slot), publicKey);
        return publicKey;
    }

    internal void ImportAddressCache(uint branch, uint start, int count, string cache)
    {
        if (!IsCacheRange(start, count))
            return;
        int keyBytes = count * ShrincsPublicKey.Size;
        int size = keyBytes + CacheTagSize;
        if (cache.Length != ((size + 2) / 3) * 4)
            return;

        var buffer = new byte[size];
        if (!Convert.TryFromBase64String(cache, buffer, out int decoded) || decoded != size)
            return;
        Span<byte> tag = stackalloc byte[CacheTagSize];
        ReadOnlySpan<byte> keys = buffer.AsSpan(0, keyBytes);
        AddressCacheMac(branch, start, count, keys, tag);
        if (!CryptographicOperations.FixedTimeEquals(tag, buffer.AsSpan(keyBytes)))
            return;

        for (int i = 0; i < count; i++)
        {
            var slot = (branch, start + (uint)i);
            if (!pq.ContainsKey(slot))
                pq.Add(slot, new ShrincsPublicKey(keys.Slice(i * ShrincsPublicKey.Size, ShrincsPublicKey.Size)));
        }
    }

    internal string? ExportAddressCache(uint branch, uint start, int count)
    {
        if (!IsCacheRange(start, count))
            return null;
        int keyBytes = count * ShrincsPublicKey.Size;
        var buffer = new byte[keyBytes + CacheTagSize];
        for (int i = 0; i < count; i++)
        {
            if (!pq.TryGetValue((branch, start + (uint)i), out var publicKey))
                return null;
            publicKey.ToBytes().CopyTo(buffer, i * ShrincsPublicKey.Size);
        }
        AddressCacheMac(branch, start, count, buffer.AsSpan(0, keyBytes), buffer.AsSpan(keyBytes));
        return Convert.ToBase64String(buffer);
    }

    private bool IsCacheRange(uint start, int count) =>
        !IsLegacy && count > 0 && start + (uint)count <= WatchLimit;

    private void AddressCacheMac(uint branch, uint start, int count, ReadOnlySpan<byte> data, Span<byte> tag)
    {
        Span<byte> header = stackalloc byte[12];
        BinaryPrimitives.WriteUInt32BigEndian(header, branch);
        BinaryPrimitives.WriteUInt32BigEndian(header[4..], start);
        BinaryPrimitives.WriteInt32BigEndian(header[8..], count);
        Span<byte> key = stackalloc byte[32];
        try
        {
            HMACSHA256.HashData(seed, IsHybrid ? "Canopy v3 SHRINCS address cache v1"u8 : "Canopy v2 SHRINCS address cache v1"u8, key);
            using var mac = IncrementalHash.CreateHMAC(HashAlgorithmName.SHA256, key);
            mac.AppendData(header);
            mac.AppendData(data);
            mac.GetHashAndReset(tag);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
        }
    }

    public Key Schnorr(uint branch, uint index) => DeriveSchnorr(account, branch, index);

    public Key HybridSchnorr(uint branch, uint index) =>
        DeriveSchnorr(hybridAccount ?? throw new InvalidOperationException("The wallet has no hybrid signing key."), branch, index);

    private static Key DeriveSchnorr(ExtKey account, uint branch, uint index)
    {
        Validate(branch, index);
        var parent = account.Derive(branch);
        using var parentKey = parent.PrivateKey;
        return parent.Derive(index).PrivateKey;
    }

    public ShrincsPrivateKey Shrincs(uint branch, uint index = 0)
    {
        Validate(branch, index);
        Span<byte> node = stackalloc byte[64];
        Span<byte> input = stackalloc byte[37];
        Span<byte> output = stackalloc byte[64];
        input[0] = 0;
        try
        {
            HMACSHA512.HashData("Bitcoin SHRINCS seed"u8, seed, node);
            uint[] path = Profile switch
            {
                LegacyProfile => LegacyAccountPath,
                HybridProfile => HybridShrincsAccountPath,
                _ => ShrincsAccountPath
            };
            foreach (uint step in path)
                DeriveHardened(step, node, input, output);
            DeriveHardened(branch, node, input, output);
            DeriveHardened(IsLegacy ? 0 : index, node, input, output);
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
        hybridAccount?.PrivateKey.Dispose();
        CryptographicOperations.ZeroMemory(seed);
    }
}

internal sealed class WalletOutput
{
    private readonly P2MRSpendInfo spendInfo;
    private readonly TapScript normalLeaf, pqLeaf;

    public WalletOutput(ExtPubKey child, ShrincsPublicKey pq, bool tagged, TaprootInternalPubKey? hybridSchnorrKey)
    {
        SchnorrKey = child.PubKey.TaprootInternalKey;
        HybridSchnorrKey = hybridSchnorrKey;
        ShrincsKey = pq;
        normalLeaf = new TapScript(new Script([32, .. SchnorrKey.ToBytes(), (byte)OpcodeType.OP_CHECKSIG]), TapLeafVersion.C0);
        byte[] pqScript = hybridSchnorrKey is not null
            ? [32, .. hybridSchnorrKey.ToBytes(), (byte)OpcodeType.OP_CHECKSIGVERIFY,
                ShrincsPublicKey.Size, .. pq.ToBytes(), (byte)OpcodeType.OP_CHECKSHRINCS]
            : tagged
            ? [32, .. SHA256.HashData(child.ChainCode), (byte)OpcodeType.OP_DROP,
                ShrincsPublicKey.Size, .. pq.ToBytes(), (byte)OpcodeType.OP_CHECKSHRINCS]
            : [ShrincsPublicKey.Size, .. pq.ToBytes(), (byte)OpcodeType.OP_CHECKSHRINCS];
        pqLeaf = new TapScript(new Script(pqScript), TapLeafVersion.C0);
        spendInfo = P2MRSpendInfo.Combine(P2MRSpendInfo.FromLeaf(normalLeaf), P2MRSpendInfo.FromLeaf(pqLeaf));
    }

    public TaprootInternalPubKey SchnorrKey { get; }
    public TaprootInternalPubKey? HybridSchnorrKey { get; }
    public ShrincsPublicKey ShrincsKey { get; }
    public Script ScriptPubKey => spendInfo.ScriptPubKey;
    public string Address => spendInfo.GetAddress(Bitcoin.Instance.Shrincsnet).ToString();

    internal string WatchDescriptor()
    {
        string schnorr = Convert.ToHexStringLower(SchnorrKey.ToBytes());
        string pq = HybridSchnorrKey is null ? $"shrincs({WalletInspection.Hex(ShrincsKey.ToBytes())})" : $"raw({pqLeaf.Script.ToHex()})";
        return HashcoverDescriptor.Parse($"mr({{pk({schnorr}),{pq}}})", Bitcoin.Instance.Shrincsnet,
            requireChecksum: false).ToString();
    }

    public WalletReply DescribeTree(uint branch, uint index, WalletDerivationView derivation) =>
        new(true, Address: Address, Branch: branch, Index: index, Root: WalletInspection.Hex(spendInfo.MerkleRoot.ToBytes()),
            ScriptPubKey: ScriptPubKey.ToHex(), Leaves:
            [
                WalletInspection.DescribeLeaf(normalLeaf, spendInfo.GetControlBlock(normalLeaf).ToBytes()),
                WalletInspection.DescribeLeaf(pqLeaf, spendInfo.GetControlBlock(pqLeaf).ToBytes())
            ], Derivation: derivation);

    public HashcoverSpendPath GetSpendPath(WalletSpendMode mode)
    {
        TapScript leaf = mode == WalletSpendMode.Schnorr ? normalLeaf : pqLeaf;
        return HashcoverSpendPath.FromP2MR(leaf, spendInfo.GetControlBlock(leaf));
    }
}

internal sealed record WalletDerivationView(string Profile, string SchnorrPath, string ShrincsPath, string? HybridSchnorrPath = null);
