using System.Security.Cryptography;
using System.Text.Json;
using NBitcoin;
using NBitcoin.Crypto;
using Wallet.Wasm;

namespace Canopy.Signer;

internal sealed class ProtectedState : IShrincsState, IDisposable
{
    private const int HeaderSize = 32 + 12 + 16;
    private const int MaxBytes = 512_000;
    private readonly IStateAnchor anchor;
    private readonly FileStream file;
    private readonly AesGcm cipher;
    private Dictionary<string, int> counters = new();
    private byte[] current = new byte[32];
    private bool ready;

    private ProtectedState(string path, IStateAnchor anchor, Mnemonic words, FileMode mode)
    {
        this.anchor = anchor;
        byte[] seed = words.DeriveSeed();
        Span<byte> key = stackalloc byte[32];
        try
        {
            HKDF.DeriveKey(HashAlgorithmName.SHA256, seed, key, salt: default, info: "Canopy/792cf696/SHRINCS/state/1"u8);
            cipher = new AesGcm(key, 16);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(key);
            CryptographicOperations.ZeroMemory(seed);
        }
        try
        {
            if (mode == FileMode.CreateNew && anchor.Read() is not null)
                throw new InvalidOperationException("The TPM slot has already been used.");
            file = new FileStream(path, mode, FileAccess.ReadWrite, FileShare.None, 1, FileOptions.WriteThrough);
            if (mode == FileMode.CreateNew)
            {
                // The initial random extension is never saved, so copying the file cannot enroll a second TPM.
                Advance(RandomNumberGenerator.GetBytes(32));
                Commit();
            }
            else
            {
                var data = ReadFile();
                current = Commitment(data.AsSpan(0, 32), SHA256.HashData(data));
                CheckAnchor();
                byte[] plain = new byte[data.Length - HeaderSize];
                cipher.Decrypt(data.AsSpan(32, 12), data.AsSpan(HeaderSize), data.AsSpan(44, 16), plain, data.AsSpan(0, 32));
                counters = JsonSerializer.Deserialize<Dictionary<string, int>>(plain) ?? throw InvalidState();
                if (counters.Values.Any(n => n is < 1 or > ShrincsReservation.LeafCount))
                    throw InvalidState();
            }
            ready = true;
        }
        catch
        {
            file?.Dispose();
            cipher.Dispose();
            throw;
        }
    }

    internal static ProtectedState Open(string path, IStateAnchor anchor, Mnemonic words) =>
        new(path, anchor, words, FileMode.Open);

    internal static Mnemonic Create(string path, IStateAnchor anchor)
    {
        var words = new Mnemonic(Wordlist.English, WordCount.Twelve);
        using var state = new ProtectedState(path, anchor, words, FileMode.CreateNew);
        return words;
    }

    public int? ReserveLeaf(ShrincsPublicKey publicKey, int leafCount)
    {
        lock (file)
        {
            if (!ready || leafCount != ShrincsReservation.LeafCount) throw InvalidState();
            ready = false;
            CheckAnchor();
            string key = Convert.ToHexStringLower(publicKey.ToBytes());
            int next = counters.GetValueOrDefault(key);
            if (next >= leafCount) return null;
            counters[key] = next + 1;
            Commit();
            ready = true;
            return next;
        }
    }

    private void Commit()
    {
        byte[] plain = JsonSerializer.SerializeToUtf8Bytes(counters);
        if (plain.Length > MaxBytes - HeaderSize) throw InvalidState();
        byte[] data = new byte[HeaderSize + plain.Length];
        current.CopyTo(data, 0);
        var nonce = data.AsSpan(32, 12);
        RandomNumberGenerator.Fill(nonce);
        cipher.Encrypt(nonce, plain, data.AsSpan(HeaderSize), data.AsSpan(44, 16), current);
        Advance(SHA256.HashData(data));
        file.Position = 0;
        file.Write(data);
        file.SetLength(data.Length);
        file.Flush(flushToDisk: true);
        if (!ReadFile().AsSpan().SequenceEqual(data)) throw InvalidState();
        CheckAnchor();
    }

    private byte[] ReadFile()
    {
        long length = file.Length;
        if (length is <= HeaderSize or > MaxBytes) throw InvalidState();
        var data = new byte[length];
        file.Position = 0;
        file.ReadExactly(data);
        return data;
    }

    private void Advance(byte[] digest)
    {
        current = Commitment(current, digest);
        anchor.Extend(digest);
        CheckAnchor();
    }

    private static byte[] Commitment(ReadOnlySpan<byte> previous, byte[] digest) =>
        SHA256.HashData([.. previous, .. digest]);

    private void CheckAnchor()
    {
        if (anchor.Read() is not { } actual || !CryptographicOperations.FixedTimeEquals(actual, current))
            throw InvalidState();
    }

    private static InvalidOperationException InvalidState() =>
        new("SHRINCS state cannot be confirmed. Review a new stateless payment.");

    public void Dispose()
    {
        lock (file)
        {
            ready = false;
            cipher.Dispose();
            file.Dispose();
        }
    }
}
