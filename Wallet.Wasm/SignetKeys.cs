using System.Buffers.Binary;
using System.Security.Cryptography;
using NBitcoin;
using NBitcoin.Crypto;

namespace Wallet.Wasm;

internal sealed class SignetKeys : IDisposable
{
    internal const uint MaxIndex = 0x7fffffff;
    internal const int WatchLimit = 500;
    internal const string Profile = "hashstone";
    internal const string Name = "Canopy · Hashstone";
    private const int CacheTagSize = 32;
    private const int EntrySize = ShrincsPublicKey.Size + P521PublicKey.Size;
    private readonly byte[] seed;
    private readonly Dictionary<ShrincsPublicKey, int> highWater = new();
    private readonly Dictionary<bool, KeySet> accounts = new();
    private readonly Dictionary<WalletKeySlot, ShrincsPublicKey> pq = new();
    private readonly Dictionary<WalletKeySlot, P521PublicKey> p521 = new();

    public SignetKeys(Mnemonic mnemonic)
    {
        seed = mnemonic.DeriveSeed();
        try
        {
            Id = Convert.ToHexStringLower(SHA256.HashData(GetKeys(false).Schnorr.Neuter().ToBytes())[..16]);
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public string Id { get; }

    private static uint Purpose(bool separate) => separate ? 1859u : 1858u;

    private KeySet GetKeys(bool separate)
    {
        if (accounts.TryGetValue(separate, out var existing))
            return existing;
        uint purpose = Purpose(separate);
        var account = DeriveAccount([1212433201, 1, 0, purpose]);
        try
        {
            var pub = account.Neuter();
            var keys = new KeySet(account, [pub.Derive(0u), pub.Derive(1u)],
                DeriveP521Branches([1212433201, 1, 4, purpose]));
            accounts.Add(separate, keys);
            return keys;
        }
        catch
        {
            account.PrivateKey.Dispose();
            throw;
        }
    }

    private P521ExtKey[] DeriveP521Branches(uint[] path)
    {
        var key = P521ExtKey.CreateFromSeed(seed);
        try
        {
            foreach (uint index in path)
            {
                using var parent = key;
                key = parent.Derive(index | 0x80000000u);
            }
            var first = key.Derive(0u);
            try
            {
                return [first, key.Derive(1u)];
            }
            catch
            {
                first.Dispose();
                throw;
            }
        }
        finally
        {
            key.Dispose();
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

    internal static WalletDerivationView DescribePaths(uint branch, uint index, bool separate = false)
    {
        uint purpose = Purpose(separate);
        return new(Name,
            FormattableString.Invariant($"m/1212433201'/1'/0'/{purpose}'/{branch}/{index}"),
            FormattableString.Invariant($"m/360'/1'/{purpose}'/{branch}'/{index}'"),
            FormattableString.Invariant($"m/1212433201'/1'/4'/{purpose}'/{branch}/{index}"),
            separate ? null : DescribePaths(branch, index, true));
    }

    internal static void Validate(uint branch, uint index)
    {
        if (branch > 1 || index > MaxIndex)
            throw new WalletInputException("Address derivation is outside the wallet's receive and change branches.");
    }

    public WalletOutput Output(uint branch, uint index)
    {
        Validate(branch, index);
        return new WalletOutput(LeafKeys(new(branch, index)), LeafKeys(new(branch, index, true)));
    }

    private WalletLeafKeys LeafKeys(WalletKeySlot slot)
    {
        var account = GetKeys(slot.Separate);
        var child = account.Branches[slot.Branch].Derive(slot.Index);
        return new(child.PubKey.TaprootInternalKey, P521Public(slot), ShrincsPublic(slot));
    }

    private ShrincsPublicKey ShrincsPublic(WalletKeySlot slot)
    {
        if (pq.TryGetValue(slot, out var publicKey))
            return publicKey;
        using var privateKey = Shrincs(slot.Branch, slot.Index, slot.Separate);
        publicKey = privateKey.PubKey;
        if (slot.Index < WatchLimit)
            pq.Add(slot, publicKey);
        return publicKey;
    }

    internal void ImportAddressCache(uint branch, uint start, int count, string cache)
    {
        if (!IsCacheRange(start, count))
            return;
        var slots = CacheSlots(branch, start, count);
        int keyBytes = slots.Length * EntrySize;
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

        var shrincsKeys = new ShrincsPublicKey[slots.Length];
        var p521Keys = new P521PublicKey[slots.Length];
        for (int i = 0; i < slots.Length; i++)
        {
            int offset = i * EntrySize;
            shrincsKeys[i] = new ShrincsPublicKey(keys.Slice(offset, ShrincsPublicKey.Size));
            if (!P521PublicKey.TryCreate(keys.Slice(offset + ShrincsPublicKey.Size, P521PublicKey.Size), out var p521Key))
                return;
            p521Keys[i] = p521Key;
        }
        for (int i = 0; i < slots.Length; i++)
        {
            pq.TryAdd(slots[i], shrincsKeys[i]);
            p521.TryAdd(slots[i], p521Keys[i]);
        }
    }

    internal string? ExportAddressCache(uint branch, uint start, int count)
    {
        if (!IsCacheRange(start, count))
            return null;
        var slots = CacheSlots(branch, start, count);
        int keyBytes = slots.Length * EntrySize;
        var buffer = new byte[keyBytes + CacheTagSize];
        for (int i = 0; i < slots.Length; i++)
        {
            if (!pq.TryGetValue(slots[i], out var publicKey))
                return null;
            int offset = i * EntrySize;
            publicKey.ToBytes().CopyTo(buffer, offset);
            if (!p521.TryGetValue(slots[i], out var p521Key))
                return null;
            p521Key.ToBytes().CopyTo(buffer, offset + ShrincsPublicKey.Size);
        }
        AddressCacheMac(branch, start, count, buffer.AsSpan(0, keyBytes), buffer.AsSpan(keyBytes));
        return Convert.ToBase64String(buffer);
    }

    private static bool IsCacheRange(uint start, int count) =>
        count > 0 && start + (uint)count <= WatchLimit;

    private static WalletKeySlot[] CacheSlots(uint branch, uint start, int count) =>
        Enumerable.Range(0, 2 * count).Select(i => new WalletKeySlot(branch, start + (uint)(i / 2), i % 2 != 0)).ToArray();

    private void AddressCacheMac(uint branch, uint start, int count, ReadOnlySpan<byte> data, Span<byte> tag)
    {
        Span<byte> header = stackalloc byte[12];
        BinaryPrimitives.WriteUInt32BigEndian(header, branch);
        BinaryPrimitives.WriteUInt32BigEndian(header[4..], start);
        BinaryPrimitives.WriteInt32BigEndian(header[8..], count);
        Span<byte> key = stackalloc byte[32];
        try
        {
            HMACSHA256.HashData(seed, "Canopy Hashstone 792cf696 address cache"u8, key);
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

    public Key Schnorr(uint branch, uint index, bool separate = false)
    {
        Validate(branch, index);
        var parent = GetKeys(separate).Schnorr.Derive(branch);
        using var parentKey = parent.PrivateKey;
        return parent.Derive(index).PrivateKey;
    }

    public P521PrivateKey P521(uint branch, uint index, bool separate = false)
    {
        Validate(branch, index);
        using var child = GetKeys(separate).P521Branches[branch].Derive(index);
        return child.ToPrivateKey();
    }

    private P521PublicKey P521Public(WalletKeySlot slot)
    {
        if (p521.TryGetValue(slot, out var publicKey))
            return publicKey;
        using var key = P521(slot.Branch, slot.Index, slot.Separate);
        publicKey = key.PubKey;
        if (slot.Index < WatchLimit)
            p521.Add(slot, publicKey);
        return publicKey;
    }

    public ShrincsPrivateKey Shrincs(uint branch, uint index = 0, bool separate = false)
    {
        Validate(branch, index);
        Span<byte> node = stackalloc byte[64];
        Span<byte> input = stackalloc byte[37];
        Span<byte> output = stackalloc byte[64];
        input[0] = 0;
        try
        {
            HMACSHA512.HashData("Bitcoin SHRINCS seed"u8, seed, node);
            DeriveHardened(360, node, input, output);
            DeriveHardened(1, node, input, output);
            DeriveHardened(Purpose(separate), node, input, output);
            DeriveHardened(branch, node, input, output);
            DeriveHardened(index, node, input, output);
            HMACSHA512.HashData("Bitcoin SHRINCS keygen"u8, node[..32], output);
            return ShrincsPrivateKey.FromSeed(output[..ShrincsPrivateKey.SeedSize], ShrincsTreeShape.Unbalanced, ShrincsReservation.TreeDepth);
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
        BinaryPrimitives.WriteUInt32BigEndian(input[33..], index | (uint)0x80000000);
        HMACSHA512.HashData(node[32..], input, output);
        output.CopyTo(node);
    }

    internal ShrincsReservation Reserve(IShrincsState store, ShrincsPublicKey key)
    {
        // Only the protected host can allocate. This session guard also rejects repeated replies.
        int? next = store.ReserveLeaf(key, ShrincsReservation.LeafCount);
        if (next is not (>= 0 and < ShrincsReservation.LeafCount) ||
            highWater.TryGetValue(key, out int prior) && next <= prior)
            throw new WalletInputException("SHRINCS state is unavailable or exhausted. Review a new stateless payment.");
        highWater[key] = next.Value;
        return new ShrincsReservation(key, next.Value);
    }

    public void Dispose()
    {
        foreach (var account in accounts.Values)
        {
            account.Schnorr.PrivateKey.Dispose();
            foreach (var branch in account.P521Branches)
                branch.Dispose();
        }
        accounts.Clear();
        highWater.Clear();
        CryptographicOperations.ZeroMemory(seed);
    }

    private sealed record KeySet(ExtKey Schnorr, ExtPubKey[] Branches, P521ExtKey[] P521Branches);
}

internal readonly record struct WalletKeySlot(uint Branch, uint Index, bool Separate = false);

internal sealed record WalletLeafKeys(TaprootInternalPubKey Schnorr, P521PublicKey P521, ShrincsPublicKey Shrincs);

internal sealed class WalletOutput
{
    private readonly WalletLeafKeys single;
    private readonly WalletLeafKeys combined;
    private readonly TapScript[] leaves;
    private readonly P2MRSpendInfo tree;

    public WalletOutput(WalletLeafKeys single, WalletLeafKeys combined)
    {
        this.single = single;
        this.combined = combined;
        leaves = WalletLeafPolicy.Leaves.Select(leaf => leaf.Script(KeysFor(leaf))).ToArray();
        P2MRSpendInfo Pair(int i) => P2MRSpendInfo.Combine(
            P2MRSpendInfo.FromLeaf(leaves[i]), P2MRSpendInfo.FromLeaf(leaves[i + 1]));
        tree = P2MRSpendInfo.Combine(Pair(0), Pair(2));
    }

    public WalletLeafKeys KeysFor(WalletLeafPolicy leaf) => leaf.SeparateKeys ? combined : single;
    public Script ScriptPubKey => tree.ScriptPubKey;
    public string Address => tree.GetAddress(Bitcoin.Instance.Shrincsnet).ToString();

    public string WatchDescriptor()
    {
        string Hidden(int i) => $"hidden({WalletInspection.Hex(leaves[i].LeafHash.ToBytes())})";
        string Pair(int i) => $"{{{Hidden(i)},{Hidden(i + 1)}}}";
        return HashcoverDescriptor.Parse($"mr({{{Pair(0)},{Pair(2)}}})", Bitcoin.Instance.Shrincsnet, false).ToString();
    }

    public WalletReply DescribeTree(uint branch, uint index) =>
        new(true, Address: Address, Branch: branch, Index: index, Root: WalletInspection.Hex(tree.MerkleRoot.ToBytes()),
            ScriptPubKey: ScriptPubKey.ToHex(), Leaves: leaves.Select(leaf =>
                WalletInspection.DescribeLeaf(leaf, tree.GetControlBlock(leaf).ToBytes())).ToArray(),
            Derivation: SignetKeys.DescribePaths(branch, index));

    public HashcoverSpendPath GetSpendPath(WalletLeafPolicy leaf)
    {
        var script = leaves[Array.IndexOf(WalletLeafPolicy.Leaves, leaf)];
        return HashcoverSpendPath.FromP2MR(script, tree.GetControlBlock(script));
    }
}

internal sealed record WalletDerivationView(string Profile, string SchnorrPath, string ShrincsPath,
    string P521Path, WalletDerivationView? Combined = null);
