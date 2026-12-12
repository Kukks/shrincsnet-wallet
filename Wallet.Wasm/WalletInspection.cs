using System.Text.Json;
using NBitcoin;

namespace Wallet.Wasm;

internal static class WalletInspection
{
    internal static WalletReply TransactionDetails(Transaction tx, JsonElement request)
    {
        Script?[] prevouts = ReadPrevoutScripts(request, tx.Inputs.Count);
        var inputs = new WalletInputView[tx.Inputs.Count];
        for (int i = 0; i < inputs.Length; i++)
            inputs[i] = DescribeInput(tx.Inputs[i], prevouts[i]);
        var network = Bitcoin.Instance.Shrincsnet;
        var outputs = tx.Outputs.Select(output => new WalletOutputView(output.Value.Satoshi, output.ScriptPubKey.ToHex(),
            output.ScriptPubKey.GetDestinationAddress(network)?.ToString())).ToArray();
        int weight = tx.GetSerializedSize(TransactionOptions.None) * 3 +
            tx.GetSerializedSize(TransactionOptions.Witness);
        return new(true, Txid: tx.GetHash().ToString(), Vsize: tx.GetVirtualSize(), Weight: weight,
            InputDetails: inputs, OutputDetails: outputs);
    }

    private static Script?[] ReadPrevoutScripts(JsonElement request, int count)
    {
        var scripts = new Script?[count];
        if (!request.TryGetProperty("prevoutScripts", out var value))
            return scripts;
        if (value.ValueKind != JsonValueKind.Array || value.GetArrayLength() != count)
            throw new WalletInputException("Funding scripts must be in input order.");
        int i = 0;
        foreach (var script in value.EnumerateArray())
        {
            if (script.ValueKind == JsonValueKind.String && script.GetString() is { Length: <= 20_000 } hex)
                scripts[i] = new Script(Convert.FromHexString(hex));
            else if (script.ValueKind != JsonValueKind.Null)
                throw new WalletInputException("A funding script is invalid.");
            i++;
        }
        return scripts;
    }

    private static WalletInputView DescribeInput(TxIn input, Script? prevoutScript)
    {
        var witness = input.WitScript;
        string[] elements = Enumerable.Range(0, witness.PushCount)
            .Select(i => Hex(witness.GetUnsafePush(i))).ToArray();
        var result = new WalletInputView(input.PrevOut.Hash.ToString(), input.PrevOut.N, elements,
            PrevoutScript: prevoutScript?.ToHex(), ScriptSig: input.ScriptSig.ToHex());
        if (prevoutScript is null || witness.PushCount == 0)
            return result;

        bool p2mr = BitcoinP2MRAddress.TryGetMerkleRoot(prevoutScript, out var root);
        bool p2tr = !p2mr && PayToTaprootTemplate.Instance.ExtractScriptPubKeyParameters(prevoutScript) is not null;
        if (!p2mr && !p2tr)
            return result;

        int count = witness.PushCount;
        byte[]? annex = null;
        if (count > 1 && witness.GetUnsafePush(count - 1) is [0x50, ..] taggedAnnex)
        {
            annex = taggedAnnex;
            count--;
        }
        if (count == 1 && p2tr)
            return result with { Path = "p2tr-key", Annex = annex is null ? null : Hex(annex) };
        if (count < 2)
            return result;

        byte[] proof = witness.GetUnsafePush(count - 1);
        var script = new Script(witness.GetUnsafePush(count - 2));
        if (p2mr && P2MRControlBlock.TryParse(proof, out var p2mrProof))
        {
            var leaf = new TapScript(script, p2mrProof.LeafVersion);
            if (p2mrProof.VerifyCommitment(leaf, root!))
                return result with { Path = "p2mr-script", Leaf = DescribeLeaf(leaf, proof), Annex = annex is null ? null : Hex(annex) };
        }
        if (p2tr && proof.Length >= 33 && proof.Length <= 33 + 32 * P2MRControlBlock.MaxDepth)
        {
            try
            {
                var control = ControlBlock.FromSlice(proof);
                var leaf = new TapScript(script, control.LeafVersion);
                if (HashcoverSpendPath.FromTaproot(leaf, control).VerifyCommitment(prevoutScript))
                    return result with { Path = "p2tr-script", Leaf = DescribeLeaf(leaf, proof), Annex = annex is null ? null : Hex(annex) };
            }
            catch (FormatException)
            {
                return result;
            }
        }
        return result;
    }

    internal static WalletLeafView DescribeLeaf(TapScript leaf, byte[] control, string? name = null) =>
        new((byte)leaf.Version, Hex(leaf.LeafHash.ToBytes()), leaf.Script.ToHex(), Hex(control),
            leaf.Script.ToOps().Select(op => new WalletOpcodeView(
                (byte)op.Code is >= 1 and <= 75 ? $"OP_PUSHBYTES_{(byte)op.Code}" : Op.GetOpName(op.Code),
                (byte)op.Code, op.PushData is null ? null : Hex(op.PushData))).ToArray(), name);

    internal static string Hex(byte[] bytes) => Convert.ToHexStringLower(bytes);
}

internal sealed record WalletLeafView(byte Version, string Hash, string Script, string Control, WalletOpcodeView[] Opcodes, string? Name);
internal sealed record WalletOpcodeView(string Name, byte Code, string? Data);
internal sealed record WalletInputView(string Txid, uint Vout, string[] Witness, string? PrevoutScript, string ScriptSig,
    string? Path = null, WalletLeafView? Leaf = null, string? Annex = null);
internal sealed record WalletOutputView(long Value, string Script, string? Address);
