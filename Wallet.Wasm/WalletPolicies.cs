using NBitcoin;
using NBitcoin.Crypto;

namespace Wallet.Wasm;

internal enum WalletLeafKind
{
    Schnorr,
    Shrincs,
    SchnorrShrincs,
    P521Shrincs
}

internal sealed record WalletLeafPolicy(
    string Id,
    string Name,
    string Mode,
    WalletLeafKind Kind,
    string[] Signers,
    string[] WitnessRoles,
    bool UsesP521,
    bool UsesSchnorr = false,
    bool Tagged = false,
    bool HybridSchnorr = false)
{
    public int[] SignatureSizes => Signers.Select(WalletPolicies.SignatureSize).ToArray();
}

internal sealed record WalletPolicy(
    string Id,
    string Name,
    string Title,
    string Summary,
    string Assurance,
    string Description,
    string PreferredMode,
    bool Registry,
    bool AllowHybridAlias,
    WalletLeafPolicy[] Leaves)
{
    public string[] Modes =>
        [.. Leaves.Select(leaf => leaf.Mode), .. AllowHybridAlias ? new[] { "hybrid" } : Array.Empty<string>()];

    public bool UsesP521 => Leaves.Any(leaf => leaf.UsesP521);
    public bool UsesSchnorr => Leaves.Any(leaf => leaf.UsesSchnorr);

    public WalletLeafPolicy? ResolveLeaf(string mode)
    {
        if (mode == "auto")
            mode = "hybrid";
        if (mode == "hybrid")
            mode = AllowHybridAlias ? PreferredMode : string.Empty;
        return Leaves.FirstOrDefault(leaf => leaf.Mode == mode);
    }

    public WalletPolicyView View(bool active) => new(
        Id, Name, Title, Summary, Assurance, Description, PreferredMode, Modes,
        Leaves.Select(leaf => new WalletPolicyLeafView(
            leaf.Id, leaf.Name, leaf.Mode, leaf.Kind.ToString(), leaf.Signers, leaf.WitnessRoles,
            leaf.SignatureSizes, leaf.UsesP521)).ToArray(), active);
}

internal static class WalletPolicies
{
    private static readonly WalletLeafPolicy Schnorr = new(
        "schnorr", "Schnorr", "schnorr", WalletLeafKind.Schnorr,
        ["schnorr"], ["Schnorr signature"], UsesP521: false, UsesSchnorr: true);

    private static readonly WalletLeafPolicy SchnorrShrincsRegistry = new(
        "schnorr-shrincs", "Schnorr + SHRINCS", "schnorr-shrincs", WalletLeafKind.SchnorrShrincs,
        ["shrincs", "schnorr"], ["SHRINCS signature", "Schnorr signature"], UsesP521: false, UsesSchnorr: true);

    private static readonly WalletLeafPolicy SchnorrShrincsLegacy = SchnorrShrincsRegistry with { HybridSchnorr = true };

    private static readonly WalletLeafPolicy Shrincs = new(
        "shrincs", "SHRINCS", "shrincs", WalletLeafKind.Shrincs,
        ["shrincs"], ["SHRINCS signature"], UsesP521: false);

    private static readonly WalletLeafPolicy TaggedShrincs = Shrincs with { Tagged = true };

    private static readonly WalletLeafPolicy P521Shrincs = new(
        "p521-shrincs", "P-521 + SHRINCS", "p521-shrincs", WalletLeafKind.P521Shrincs,
        ["shrincs", "p521"], ["SHRINCS signature", "P-521 signature"], UsesP521: true);

    internal static readonly WalletPolicy Legacy = new(
        "v1", "Canopy v1", "Original wallet", "Schnorr | SHRINCS", "Legacy compatibility",
        "The original tagged P2MR wallet with a shared SHRINCS branch key.",
        "shrincs", Registry: false, AllowHybridAlias: false, [Schnorr, TaggedShrincs]);

    internal static readonly WalletPolicy PerAddress = new(
        "v2", "Canopy v2", "Per-address SHRINCS", "Schnorr | SHRINCS", "Legacy compatibility",
        "One Schnorr key and one hardened SHRINCS key per address.",
        "shrincs", Registry: false, AllowHybridAlias: false, [Schnorr, Shrincs]);

    internal static readonly WalletPolicy Hybrid = new(
        "v3", "Canopy v3", "Schnorr + SHRINCS", "Schnorr | (Schnorr + SHRINCS)", "Hybrid fallback",
        "A cheap Schnorr path plus a hybrid path requiring both Schnorr and SHRINCS.",
        "schnorr-shrincs", Registry: false, AllowHybridAlias: true, [Schnorr, SchnorrShrincsLegacy]);

    internal static readonly WalletPolicy Everyday = new(
        "v4", "Canopy v4", "Everyday", "Schnorr | (P-521 + SHRINCS)", "Everyday",
        "The default policy. Schnorr alone for low fees, or P-521 with SHRINCS for a hybrid path.",
        "p521-shrincs", Registry: true, AllowHybridAlias: true, [Schnorr, P521Shrincs]);

    internal static readonly WalletPolicy NoSecp = new(
        "v5", "Canopy v5", "No-secp high assurance", "P-521 + SHRINCS", "High assurance",
        "Every spend requires both P-521 and SHRINCS, with no secp256k1 leaf.",
        "p521-shrincs", Registry: true, AllowHybridAlias: true, [P521Shrincs]);

    internal static readonly WalletPolicy DualHybrid = new(
        "v6", "Canopy v6", "Dual-hybrid vault", "(Schnorr + SHRINCS) | (P-521 + SHRINCS)", "High assurance",
        "Every leaf requires SHRINCS plus an ECC key. There is no ECC-only or SHRINCS-only path.",
        "p521-shrincs", Registry: true, AllowHybridAlias: true, [SchnorrShrincsRegistry, P521Shrincs]);

    internal static readonly WalletPolicy NoNist = new(
        "v7", "Canopy v7", "No-NIST high assurance", "Schnorr + SHRINCS", "High assurance",
        "Every spend requires both Schnorr and SHRINCS, with no P-521 leaf.",
        "schnorr-shrincs", Registry: true, AllowHybridAlias: true, [SchnorrShrincsRegistry]);

    internal static readonly WalletPolicy[] RegistryPolicies = [Everyday, NoSecp, DualHybrid, NoNist];
    internal static readonly WalletPolicy[] All = [Legacy, PerAddress, Hybrid, Everyday, NoSecp, DualHybrid, NoNist];

    internal static WalletPolicy ForProfile(string profile) => profile switch
    {
        "v1" => Legacy,
        "v2" => PerAddress,
        "v3" => Hybrid,
        "v4" => Everyday,
        _ => throw new WalletInputException("Choose a supported Canopy recovery profile.")
    };

    internal static WalletPolicy ForRegistryPolicy(string? policy)
    {
        if (string.IsNullOrEmpty(policy))
            return Everyday;
        return RegistryPolicies.FirstOrDefault(item => item.Id == policy)
            ?? throw new WalletInputException("Choose a supported Canopy wallet policy.");
    }

    internal static WalletPolicy ForWallet(string profile, string? policy)
    {
        var wallet = ForProfile(profile);
        if (!wallet.Registry)
        {
            if (!string.IsNullOrEmpty(policy) && policy != profile)
                throw new WalletInputException("The selected policy does not match this legacy wallet profile.");
            return wallet;
        }
        return ForRegistryPolicy(policy);
    }

    internal static WalletPolicy ForId(string policy) =>
        All.FirstOrDefault(item => item.Id == policy)
        ?? throw new WalletInputException("Choose a supported Canopy wallet policy.");

    internal static uint Purpose(WalletPolicy policy) => policy.Id switch
    {
        "v1" or "v2" => 1850,
        "v3" => 1851,
        "v4" => 1852,
        "v5" => 1853,
        "v6" => 1854,
        "v7" => 1855,
        _ => throw new ArgumentOutOfRangeException(nameof(policy))
    };

    internal static uint[] SchnorrAccountPath(WalletPolicy policy) => policy.Id switch
    {
        "v1" => [1212433201, 1, 2, Purpose(policy)],
        "v2" => [1212433201, 1, 0, Purpose(policy)],
        "v3" => [1212433201, 1, 0, Purpose(policy)],
        _ => [1212433201, 1, 0, Purpose(policy)]
    };

    internal static uint[] P521AccountPath(WalletPolicy policy) => [1212433201, 1, 4, Purpose(policy)];

    internal static uint[] ShrincsPath(WalletPolicy policy) => policy.Id switch
    {
        "v1" => [1212433201, 1, 2, 1850],
        "v2" => [360, 1, 1850],
        "v3" => [360, 1, 1851],
        _ => [360, 1, Purpose(policy)]
    };

    internal static string FormatPath(uint[] path) =>
        "m/" + string.Join("/", path.Select(step => step.ToString(System.Globalization.CultureInfo.InvariantCulture) + "'"));

    internal static int SignatureSize(string signer) => signer switch
    {
        "schnorr" => 64,
        "p521" => P521PublicKey.SignatureSize,
        "shrincs" => ShrincsPublicKey.StatelessSignatureSize,
        _ => throw new ArgumentOutOfRangeException(nameof(signer))
    };

    internal static Script LeafScript(WalletLeafPolicy leaf, TaprootInternalPubKey? schnorr,
        TaprootInternalPubKey? hybridSchnorr, P521PublicKey? p521, ShrincsPublicKey shrincs, byte[]? derivationTag)
    {
        return leaf.Kind switch
        {
            WalletLeafKind.Schnorr =>
                new Script([32, .. (schnorr ?? throw new InvalidOperationException("The wallet has no Schnorr key.")).ToBytes(),
                    (byte)OpcodeType.OP_CHECKSIG]),
            WalletLeafKind.Shrincs when leaf.Tagged =>
                new Script([32, .. (derivationTag ?? throw new InvalidOperationException("The tagged leaf is missing its derivation tag.")),
                    (byte)OpcodeType.OP_DROP, ShrincsPublicKey.Size, .. shrincs.ToBytes(),
                    (byte)OpcodeType.OP_CHECKSHRINCS]),
            WalletLeafKind.Shrincs =>
                new Script([ShrincsPublicKey.Size, .. shrincs.ToBytes(), (byte)OpcodeType.OP_CHECKSHRINCS]),
            WalletLeafKind.SchnorrShrincs when leaf.HybridSchnorr =>
                new Script([32, .. (hybridSchnorr ?? throw new InvalidOperationException("The wallet has no hybrid Schnorr key.")).ToBytes(),
                    (byte)OpcodeType.OP_CHECKSIGVERIFY, ShrincsPublicKey.Size, .. shrincs.ToBytes(),
                    (byte)OpcodeType.OP_CHECKSHRINCS]),
            WalletLeafKind.SchnorrShrincs =>
                new Script([32, .. (schnorr ?? throw new InvalidOperationException("The wallet has no Schnorr key.")).ToBytes(),
                    (byte)OpcodeType.OP_CHECKSIGVERIFY, ShrincsPublicKey.Size, .. shrincs.ToBytes(),
                    (byte)OpcodeType.OP_CHECKSHRINCS]),
            WalletLeafKind.P521Shrincs =>
                new Script([P521PublicKey.Size, .. (p521 ?? throw new InvalidOperationException("The wallet has no P-521 key.")).ToBytes(),
                    (byte)OpcodeType.OP_CHECKSIGVERIFY, ShrincsPublicKey.Size, .. shrincs.ToBytes(),
                    (byte)OpcodeType.OP_CHECKSHRINCS]),
            _ => throw new ArgumentOutOfRangeException(nameof(leaf))
        };
    }
}

internal sealed record WalletPolicyView(
    string Id,
    string Name,
    string Title,
    string Summary,
    string Assurance,
    string Description,
    string PreferredMode,
    string[] Modes,
    WalletPolicyLeafView[] Leaves,
    bool Active);

internal sealed record WalletPolicyLeafView(
    string Id,
    string Name,
    string Mode,
    string Kind,
    string[] Signers,
    string[] WitnessRoles,
    int[] SignatureSizes,
    bool UsesP521);
