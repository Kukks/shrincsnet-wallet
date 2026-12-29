using System.Security.Cryptography;
using Tpm2Lib;

namespace Canopy.Signer;

internal interface IStateAnchor
{
    byte[]? Read();
    void Extend(byte[] digest);
}

internal sealed class TpmAnchor : IStateAnchor
{
    internal const NvAttr Attributes = NvAttr.Extend | NvAttr.Authread | NvAttr.Authwrite | NvAttr.NoDa;
    private readonly Tpm2 tpm;
    private readonly TpmHandle handle;
    private bool written;

    internal TpmAnchor(Tpm2 tpm, uint index, byte[] authorization)
    {
        if (index is < 0x01000000 or > 0x01ffffff || authorization.Length is < 16 or > 32)
            throw new ArgumentException("Expected a dedicated TPM NV index and 16 to 32 bytes of authorization.");
        this.tpm = tpm;
        handle = new TpmHandle(index);
        var area = tpm.NvReadPublic(handle, out _);
        if (area.nameAlg != TpmAlgId.Sha256 || area.dataSize != 32 ||
            (area.attributes & ~NvAttr.Written) != Attributes)
            throw new InvalidOperationException("The NV index must be a non-orderly SHA-256 extend index with authread, authwrite and noDA.");
        written = area.attributes.HasFlag(NvAttr.Written);
        handle.SetAuth(new AuthValue(authorization.ToArray()));
    }

    public byte[]? Read() => written ? tpm.NvRead(handle, handle, 32, 0) : null;

    public void Extend(byte[] digest)
    {
        if (digest.Length != SHA256.HashSizeInBytes) throw new ArgumentException("Expected a SHA-256 digest.");
        tpm.NvExtend(handle, handle, digest);
        written = true;
    }
}
