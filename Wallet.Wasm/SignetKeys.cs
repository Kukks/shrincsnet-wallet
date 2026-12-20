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
    internal const string HashstoneProfile = "v4";
    private const int CacheTagSize = 32;
    private readonly byte[] seed;
    private readonly Dictionary<string, PolicyKeySet> policyKeys = new();
    private readonly Dictionary<(string Policy, uint Branch, uint Index), ShrincsPublicKey> pq = new();
    private readonly Dictionary<(string Policy, uint Branch, uint Index), P521PublicKey> p521 = new();

    public SignetKeys(Mnemonic mnemonic, string profile = LegacyProfile, string? policy = null)
    {
        var walletPolicy = WalletPolicies.ForProfile(profile);
        if (!walletPolicy.Registry && !string.IsNullOrEmpty(policy) && policy != profile)
            throw new WalletInputException("The selected policy does not match this legacy wallet profile.");
        Profile = profile;
        ActivePolicy = walletPolicy.Registry ? WalletPolicies.ForRegistryPolicy(policy).Id : profile;
        seed = mnemonic.DeriveSeed();
        try
        {
            var identity = GetKeys(walletPolicy.Registry ? WalletPolicies.Everyday : walletPolicy);
            Id = Convert.ToHexStringLower(SHA256.HashData(identity.AccountPublic!.ToBytes())[..16]);
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public string Id { get; }
    public string Profile { get; }
    public string ActivePolicy { get; private set; }
    internal bool Registry => Profile == HashstoneProfile;
    internal bool IsLegacy => Profile == LegacyProfile;
    internal bool IsHybrid => Profile == HybridProfile;
    internal bool IsHashstone => Profile == HashstoneProfile;

    internal void SetActivePolicy(string policy)
    {
        if (!Registry)
            throw new WalletInputException("Only the Canopy v4 policy wallet supports in-place policy rotation.");
        ActivePolicy = WalletPolicies.ForRegistryPolicy(policy).Id;
    }

    internal WalletPolicy ResolvePolicy(string? policy)
    {
        if (Registry)
            return WalletPolicies.ForRegistryPolicy(string.IsNullOrEmpty(policy) ? ActivePolicy : policy);
        if (!string.IsNullOrEmpty(policy) && policy != Profile)
            throw new WalletInputException("The selected policy does not match this legacy wallet profile.");
        return WalletPolicies.ForProfile(Profile);
    }

    internal WalletPolicyView[] PolicyViews()
    {
        if (!Registry)
            return [WalletPolicies.ForProfile(Profile).View(true)];
        return WalletPolicies.RegistryPolicies.Select(policy => policy.View(policy.Id == ActivePolicy)).ToArray();
    }

    private PolicyKeySet GetKeys(WalletPolicy policy)
    {
        if (policyKeys.TryGetValue(policy.Id, out var existing))
            return existing;
        if (Registry && !WalletPolicies.RegistryPolicies.Any(item => item.Id == policy.Id) ||
            !Registry && policy.Id != Profile)
            throw new WalletInputException("The selected policy is not available in this wallet.");
        var result = new PolicyKeySet(policy);
        try
        {
            result.SchnorrAccount = DeriveAccount(WalletPolicies.SchnorrAccountPath(policy));
            result.AccountPublic = result.SchnorrAccount.Neuter();
            result.SchnorrBranches = [result.AccountPublic.Derive(0u), result.AccountPublic.Derive(1u)];
            if (policy.Leaves.Any(leaf => leaf.HybridSchnorr))
            {
                result.HybridSchnorrAccount = DeriveAccount([1212433201, 1, 1, 1851]);
                var hybridPublic = result.HybridSchnorrAccount.Neuter();
                result.HybridBranches = [hybridPublic.Derive(0u), hybridPublic.Derive(1u)];
            }
            if (policy.UsesP521)
                result.P521Branches = DeriveP521Branches(policy);
            policyKeys.Add(policy.Id, result);
            return result;
        }
        catch
        {
            result.Dispose();
            throw;
        }
    }

    private P521ExtKey[] DeriveP521Branches(WalletPolicy policy)
    {
        var account = P521ExtKey.CreateFromSeed(seed);
        try
        {
            var key = account;
            try
            {
                foreach (uint step in WalletPolicies.P521AccountPath(policy))
                {
                    var child = key.Derive(step | 0x80000000u);
                    if (!ReferenceEquals(key, account)) key.Dispose();
                    key = child;
                }
                var first = key.Derive(0u);
                P521ExtKey? second = null;
                try
                {
                    second = key.Derive(1u);
                    return [first, second];
                }
                catch
                {
                    first.Dispose();
                    second?.Dispose();
                    throw;
                }
            }
            finally
            {
                if (!ReferenceEquals(key, account)) key.Dispose();
            }
        }
        finally
        {
            account.Dispose();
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

    internal WalletDerivationView DescribePaths(string? policy, uint branch, uint index)
    {
        var resolved = ResolvePolicy(policy);
        var accountPath = WalletPolicies.FormatPath(WalletPolicies.SchnorrAccountPath(resolved));
        uint purpose = WalletPolicies.Purpose(resolved);
        string? schnorr = resolved.UsesSchnorr ? FormattableString.Invariant($"{accountPath}/{branch}/{index}") : null;
        string? hybridSchnorr = resolved.Leaves.Any(leaf => leaf.HybridSchnorr)
            ? FormattableString.Invariant($"m/1212433201'/1'/1'/1851'/{branch}/{index}") : null;
        string? p521Path = resolved.UsesP521
            ? FormattableString.Invariant($"{WalletPolicies.FormatPath(WalletPolicies.P521AccountPath(resolved))}/{branch}/{index}") : null;
        string shrincs = resolved.Id == LegacyProfile
            ? FormattableString.Invariant($"{WalletPolicies.FormatPath(WalletPolicies.ShrincsPath(resolved))}/{branch}'/0'")
            : FormattableString.Invariant($"m/360'/1'/{purpose}'/{branch}'/{index}'");
        return new(resolved.Name, schnorr, shrincs, hybridSchnorr, p521Path);
    }

    internal static void Validate(uint branch, uint index)
    {
        if (branch > 1 || index > MaxIndex)
            throw new WalletInputException("Address derivation is outside the wallet's receive and change branches.");
    }

    public WalletOutput Output(uint branch, uint index, string? policy = null)
    {
        Validate(branch, index);
        var resolved = ResolvePolicy(policy);
        var keys = GetKeys(resolved);
        var child = keys.SchnorrBranches![branch].Derive(index);
        var schnorrKey = child.PubKey.TaprootInternalKey;
        var hybridSchnorrKey = keys.HybridBranches?[branch].Derive(index).PubKey.TaprootInternalKey;
        var shrincs = ShrincsPublic(resolved, branch, index);
        P521PublicKey? p521Key = resolved.UsesP521 ? P521Public(resolved, branch, index) : null;
        return new WalletOutput(resolved, child, schnorrKey, hybridSchnorrKey, p521Key, shrincs);
    }

    public string WatchDescriptor(uint branch, int count = 20, string? policy = null)
    {
        Validate(branch, 0);
        var resolved = ResolvePolicy(policy);
        var keys = GetKeys(resolved);
        var network = Bitcoin.Instance.Shrincsnet;
        if (resolved.Id == LegacyProfile)
            return HashcoverDescriptor.CreateTaggedWallet(keys.SchnorrBranches![branch], ShrincsPublic(resolved, branch, 0), network).ToString();
        if (count < 1 || count > WatchLimit)
            throw new WalletInputException("Export between 1 and 500 watch-only addresses per branch.");

        var descriptors = new string[count];
        for (int i = 0; i < count; i++)
            descriptors[i] = Output(branch, (uint)i, resolved.Id).WatchDescriptor();
        return string.Join('\n', descriptors);
    }

    internal WalletLeafPolicy? ResolveLeaf(string policy, string mode) =>
        ResolvePolicy(policy).ResolveLeaf(mode);

    private ShrincsPublicKey ShrincsPublic(WalletPolicy policy, uint branch, uint index)
    {
        var slot = (policy.Id, branch, index);
        if (pq.TryGetValue(slot, out var publicKey))
            return publicKey;
        using var privateKey = Shrincs(policy.Id, branch, index);
        publicKey = privateKey.PubKey;
        if (index < WatchLimit)
            pq.Add(slot, publicKey);
        return publicKey;
    }

    internal void ImportAddressCache(string policyId, uint branch, uint start, int count, string cache)
    {
        var policy = ResolvePolicy(policyId);
        if (!IsCacheRange(policy, start, count))
            return;
        int entrySize = policy.UsesP521 ? ShrincsPublicKey.Size + P521PublicKey.Size : ShrincsPublicKey.Size;
        int keyBytes = count * entrySize;
        int size = keyBytes + CacheTagSize;
        if (cache.Length != ((size + 2) / 3) * 4)
            return;

        var buffer = new byte[size];
        if (!Convert.TryFromBase64String(cache, buffer, out int decoded) || decoded != size)
            return;
        Span<byte> tag = stackalloc byte[CacheTagSize];
        ReadOnlySpan<byte> keys = buffer.AsSpan(0, keyBytes);
        AddressCacheMac(policy, branch, start, count, keys, tag);
        if (!CryptographicOperations.FixedTimeEquals(tag, buffer.AsSpan(keyBytes)))
            return;

        var shrincsKeys = new ShrincsPublicKey[count];
        var p521Keys = policy.UsesP521 ? new P521PublicKey[count] : null;
        for (int i = 0; i < count; i++)
        {
            int offset = i * entrySize;
            shrincsKeys[i] = new ShrincsPublicKey(keys.Slice(offset, ShrincsPublicKey.Size));
            if (p521Keys is not null)
            {
                if (!P521PublicKey.TryCreate(keys.Slice(offset + ShrincsPublicKey.Size, P521PublicKey.Size), out var p521Key))
                    return;
                p521Keys[i] = p521Key;
            }
        }
        for (int i = 0; i < count; i++)
        {
            var slot = (policy.Id, branch, start + (uint)i);
            pq.TryAdd(slot, shrincsKeys[i]);
            if (p521Keys is not null)
                p521.TryAdd(slot, p521Keys[i]);
        }
    }

    internal string? ExportAddressCache(string policyId, uint branch, uint start, int count)
    {
        var policy = ResolvePolicy(policyId);
        if (!IsCacheRange(policy, start, count))
            return null;
        int entrySize = policy.UsesP521 ? ShrincsPublicKey.Size + P521PublicKey.Size : ShrincsPublicKey.Size;
        int keyBytes = count * entrySize;
        var buffer = new byte[keyBytes + CacheTagSize];
        for (int i = 0; i < count; i++)
        {
            if (!pq.TryGetValue((policy.Id, branch, start + (uint)i), out var publicKey))
                return null;
            int offset = i * entrySize;
            publicKey.ToBytes().CopyTo(buffer, offset);
            if (policy.UsesP521)
            {
                if (!p521.TryGetValue((policy.Id, branch, start + (uint)i), out var p521Key))
                    return null;
                p521Key.ToBytes().CopyTo(buffer, offset + ShrincsPublicKey.Size);
            }
        }
        AddressCacheMac(policy, branch, start, count, buffer.AsSpan(0, keyBytes), buffer.AsSpan(keyBytes));
        return Convert.ToBase64String(buffer);
    }

    private static bool IsCacheRange(WalletPolicy policy, uint start, int count) =>
        policy.Id != LegacyProfile && count > 0 && start + (uint)count <= WatchLimit;

    private void AddressCacheMac(WalletPolicy policy, uint branch, uint start, int count, ReadOnlySpan<byte> data, Span<byte> tag)
    {
        Span<byte> header = stackalloc byte[12];
        BinaryPrimitives.WriteUInt32BigEndian(header, branch);
        BinaryPrimitives.WriteUInt32BigEndian(header[4..], start);
        BinaryPrimitives.WriteInt32BigEndian(header[8..], count);
        Span<byte> key = stackalloc byte[32];
        try
        {
            ReadOnlySpan<byte> label = policy.Id switch
            {
                "v2" => "Canopy v2 SHRINCS address cache v1"u8,
                "v3" => "Canopy v3 SHRINCS address cache v1"u8,
                "v4" => "Canopy v4 Hashstone address cache v1"u8,
                "v5" => "Canopy v5 No-secp address cache v1"u8,
                "v6" => "Canopy v6 dual-hybrid address cache v1"u8,
                "v7" => "Canopy v7 No-NIST address cache v1"u8,
                _ => throw new InvalidOperationException("Unsupported address cache policy.")
            };
            HMACSHA256.HashData(seed, label, key);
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

    public Key Schnorr(uint branch, uint index) => Schnorr(ActivePolicy, branch, index);

    public Key Schnorr(string policy, uint branch, uint index)
    {
        Validate(branch, index);
        var keys = GetKeys(ResolvePolicy(policy));
        return DeriveSchnorr(keys.SchnorrAccount!, branch, index);
    }

    public Key HybridSchnorr(uint branch, uint index) => HybridSchnorr(ActivePolicy, branch, index);

    public Key HybridSchnorr(string policy, uint branch, uint index)
    {
        Validate(branch, index);
        var keys = GetKeys(ResolvePolicy(policy));
        return DeriveSchnorr(keys.HybridSchnorrAccount ?? throw new InvalidOperationException("The wallet has no hybrid signing key."), branch, index);
    }

    public P521PrivateKey P521(uint branch, uint index) => P521(ActivePolicy, branch, index);

    public P521PrivateKey P521(string policy, uint branch, uint index)
    {
        Validate(branch, index);
        var keys = GetKeys(ResolvePolicy(policy));
        var branches = keys.P521Branches ?? throw new InvalidOperationException("The wallet has no P-521 signing key.");
        using var child = branches[branch].Derive(index);
        return child.ToPrivateKey();
    }

    internal P521PublicKey P521Public(WalletPolicy policy, uint branch, uint index)
    {
        var slot = (policy.Id, branch, index);
        if (p521.TryGetValue(slot, out var publicKey))
            return publicKey;
        using var key = P521(policy.Id, branch, index);
        publicKey = key.PubKey;
        if (index < WatchLimit)
            p521.Add(slot, publicKey);
        return publicKey;
    }

    private static Key DeriveSchnorr(ExtKey account, uint branch, uint index)
    {
        Validate(branch, index);
        var parent = account.Derive(branch);
        using var parentKey = parent.PrivateKey;
        return parent.Derive(index).PrivateKey;
    }

    public ShrincsPrivateKey Shrincs(uint branch, uint index = 0) => Shrincs(ActivePolicy, branch, index);

    public ShrincsPrivateKey Shrincs(string policy, uint branch, uint index = 0)
    {
        Validate(branch, index);
        var resolved = ResolvePolicy(policy);
        Span<byte> node = stackalloc byte[64];
        Span<byte> input = stackalloc byte[37];
        Span<byte> output = stackalloc byte[64];
        input[0] = 0;
        try
        {
            HMACSHA512.HashData("Bitcoin SHRINCS seed"u8, seed, node);
            foreach (uint step in WalletPolicies.ShrincsPath(resolved))
                DeriveHardened(step, node, input, output);
            DeriveHardened(branch, node, input, output);
            DeriveHardened(resolved.Id == LegacyProfile ? 0 : index, node, input, output);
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
        BinaryPrimitives.WriteUInt32BigEndian(input[33..], index | (uint)0x80000000);
        HMACSHA512.HashData(node[32..], input, output);
        output.CopyTo(node);
    }

    public void Dispose()
    {
        foreach (var keys in policyKeys.Values)
            keys.Dispose();
        policyKeys.Clear();
        CryptographicOperations.ZeroMemory(seed);
    }

    private sealed class PolicyKeySet(WalletPolicy policy) : IDisposable
    {
        public WalletPolicy Policy { get; } = policy;
        public ExtKey? SchnorrAccount { get; set; }
        public ExtPubKey? AccountPublic { get; set; }
        public ExtPubKey[]? SchnorrBranches { get; set; }
        public ExtKey? HybridSchnorrAccount { get; set; }
        public ExtPubKey[]? HybridBranches { get; set; }
        public P521ExtKey[]? P521Branches { get; set; }

        public void Dispose()
        {
            SchnorrAccount?.PrivateKey.Dispose();
            HybridSchnorrAccount?.PrivateKey.Dispose();
            if (P521Branches is not null)
                foreach (var branch in P521Branches)
                    branch.Dispose();
        }
    }
}

internal sealed class WalletOutput
{
    private readonly P2MRSpendInfo spendInfo;
    private readonly Dictionary<string, TapScript> leafScripts;
    private readonly WalletLeafPolicy[] leafOrder;
    private readonly string descriptorExpression;

    public WalletOutput(WalletPolicy policy, ExtPubKey child, TaprootInternalPubKey schnorrKey,
        TaprootInternalPubKey? hybridSchnorrKey, P521PublicKey? p521Key, ShrincsPublicKey shrincsKey)
    {
        Policy = policy;
        SchnorrKey = schnorrKey;
        HybridSchnorrKey = hybridSchnorrKey;
        P521Key = p521Key;
        ShrincsKey = shrincsKey;
        byte[] derivationTag = SHA256.HashData(child.ChainCode);
        leafScripts = new Dictionary<string, TapScript>();
        var trees = new List<P2MRSpendInfo>();
        var descriptorLeaves = new List<string>();
        foreach (var leaf in policy.Leaves)
        {
            var script = WalletPolicies.LeafScript(leaf, schnorrKey, hybridSchnorrKey, p521Key, shrincsKey, derivationTag);
            var tap = new TapScript(script, TapLeafVersion.C0);
            leafScripts.Add(leaf.Id, tap);
            trees.Add(P2MRSpendInfo.FromLeaf(tap));
            descriptorLeaves.Add(leaf.Kind switch
            {
                WalletLeafKind.Schnorr => $"pk({Convert.ToHexStringLower(schnorrKey.ToBytes())})",
                WalletLeafKind.Shrincs when !leaf.Tagged => $"shrincs({Convert.ToHexStringLower(shrincsKey.ToBytes())})",
                _ => $"raw({script.ToHex()})"
            });
        }
        leafOrder = policy.Leaves;
        spendInfo = trees[0];
        for (int i = 1; i < trees.Count; i++)
            spendInfo = P2MRSpendInfo.Combine(spendInfo, trees[i]);
        var expression = descriptorLeaves[0];
        for (int i = 1; i < descriptorLeaves.Count; i++)
            expression = "{" + expression + "," + descriptorLeaves[i] + "}";
        descriptorExpression = $"mr({expression})";
    }

    public WalletPolicy Policy { get; }
    public TaprootInternalPubKey SchnorrKey { get; }
    public TaprootInternalPubKey? HybridSchnorrKey { get; }
    public P521PublicKey? P521Key { get; }
    public ShrincsPublicKey ShrincsKey { get; }
    public Script ScriptPubKey => spendInfo.ScriptPubKey;
    public string Address => spendInfo.GetAddress(Bitcoin.Instance.Shrincsnet).ToString();
    internal IEnumerable<WalletLeafPolicy> Leaves => leafOrder;

    internal string WatchDescriptor() =>
        HashcoverDescriptor.Parse(descriptorExpression, Bitcoin.Instance.Shrincsnet, requireChecksum: false).ToString();

    public WalletReply DescribeTree(uint branch, uint index, WalletDerivationView derivation) =>
        new(true, Address: Address, Branch: branch, Index: index, Root: WalletInspection.Hex(spendInfo.MerkleRoot.ToBytes()),
            ScriptPubKey: ScriptPubKey.ToHex(), Policy: Policy.Id,
            Leaves: leafOrder.Select(leaf =>
                WalletInspection.DescribeLeaf(leafScripts[leaf.Id], spendInfo.GetControlBlock(leafScripts[leaf.Id]).ToBytes())).ToArray(),
            Derivation: derivation);

    public HashcoverSpendPath GetSpendPath(string mode)
    {
        var leaf = Policy.ResolveLeaf(mode) ??
            throw new WalletInputException($"Choose a spend path supported by {Policy.Name}: {string.Join(", ", Policy.Leaves.Select(item => item.Name))}.");
        return HashcoverSpendPath.FromP2MR(leafScripts[leaf.Id], spendInfo.GetControlBlock(leafScripts[leaf.Id]));
    }

    public HashcoverSpendPath GetSpendPath(WalletLeafPolicy leaf) =>
        HashcoverSpendPath.FromP2MR(leafScripts[leaf.Id], spendInfo.GetControlBlock(leafScripts[leaf.Id]));
}

internal sealed record WalletDerivationView(string Profile, string? SchnorrPath, string ShrincsPath, string? HybridSchnorrPath = null,
    string? P521Path = null);
