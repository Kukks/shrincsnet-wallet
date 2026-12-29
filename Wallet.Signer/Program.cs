using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using Canopy.Signer;
using NBitcoin;
using Tpm2Lib;
using Wallet.Wasm;

if (args is not (["new", _, _] or ["sign", _, _, _]) ||
    !uint.TryParse(args[1], NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out uint index) ||
    Console.IsInputRedirected || Console.IsOutputRedirected)
{
    Console.Error.WriteLine("Use an interactive terminal. Commands are new <hex-index> <state-file> or sign <hex-index> <state-file> <request-file>.");
    return 2;
}

try
{
    Console.WriteLine("Canopy · Hashstone signet test coins only");
    if (args[0] == "new")
    {
        Console.WriteLine("This permanently enrolls an unused TPM slot and creates a new wallet. Keep the 12 test words private.");
        if (!Confirm("CREATE")) return 1;
        using var tpm = Connect();
        var words = ProtectedState.Create(args[2], Unlock(tpm, index));
        Console.WriteLine("Record these test words, then restore them in Canopy. They will only be shown once.");
        Console.WriteLine(words.ToString());
        return 0;
    }

    var mnemonic = new Mnemonic(Secret("12 test words", 320), Wordlist.English);
    if (mnemonic.Words.Length != 12 || !mnemonic.IsValidChecksum)
        throw new WalletInputException("Expected 12 valid English test words.");
    using var keys = new SignetKeys(mnemonic);
    using var file = File.OpenRead(args[3]);
    if (file.Length > 20_000_000) throw new WalletInputException("The signing request is too large.");
    using var document = JsonDocument.Parse(file, new JsonDocumentOptions { AllowDuplicateProperties = false });
    var request = document.RootElement;
    var review = WalletApi.OfflinePayment(keys, request);
    Console.WriteLine($"Pay {review.Amount} sats to {request.GetProperty("address").GetString()}");
    Console.WriteLine($"Fee {review.Fee} sats for at most {review.Vsize} vB. A smaller witness keeps the fee fixed.");
    Console.WriteLine($"Change {review.Change} sats. {review.Inputs} inputs via {review.InputSpending![0].PathName}.");
    Console.WriteLine("Check the recipient and fee. Signing permanently consumes one SHRINCS reservation per input.");
    if (!Confirm("SIGN")) return 1;
    using var device = Connect();
    using var state = ProtectedState.Open(args[2], Unlock(device, index), mnemonic);
    var signed = WalletApi.OfflinePayment(keys, request, state);
    Console.WriteLine($"Signed {signed.Vsize} vB at {signed.Fee / (decimal)signed.Vsize!:0.00} sat/vB. Import this Base64 PSBT in Canopy.");
    Console.WriteLine(signed.Psbt);
    return 0;
}
catch (WalletInputException error)
{
    Console.Error.WriteLine(error.Message);
    return 1;
}
catch (Exception)
{
    Console.Error.WriteLine("Could not verify the request, TPM or state file. Do not recreate state. Use a fresh stateless review.");
    return 1;
}

static Tpm2 Connect()
{
    Tpm2Device device = OperatingSystem.IsWindows() ? new TbsDevice() :
        OperatingSystem.IsLinux() ? new LinuxTpmDevice("/dev/tpmrm0") : throw new PlatformNotSupportedException();
    device.Connect();
    return new Tpm2(device);
}

static TpmAnchor Unlock(Tpm2 tpm, uint index)
{
    byte[] auth = Convert.FromHexString(Secret("Dedicated TPM NV authorization in hex", 64));
    try
    {
        return new TpmAnchor(tpm, index, auth);
    }
    finally
    {
        CryptographicOperations.ZeroMemory(auth);
    }
}

static bool Confirm(string action)
{
    Console.Write($"Type {action} to proceed. ");
    return Console.ReadLine() == action;
}

static string Secret(string label, int limit)
{
    Console.Write(label + " (hidden) ");
    Span<char> buffer = stackalloc char[limit];
    try
    {
        int count = 0;
        while (true)
        {
            var key = Console.ReadKey(true);
            if (key.Key == ConsoleKey.Enter)
            {
                Console.WriteLine();
                return new string(buffer[..count]);
            }
            if (key.Key == ConsoleKey.Backspace && count > 0) count--;
            if (!char.IsControl(key.KeyChar))
            {
                if (count == limit) throw new WalletInputException("Input exceeds the expected length.");
                buffer[count++] = key.KeyChar;
            }
        }
    }
    finally
    {
        buffer.Clear();
    }
}
