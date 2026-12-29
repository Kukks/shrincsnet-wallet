#include <coins.h>
#include <consensus/validation.h>
#include <crypto/hex_base.h>
#include <policy/feerate.h>
#include <policy/policy.h>
#include <primitives/transaction.h>
#include <script/interpreter.h>
#include <script/script_error.h>
#include <streams.h>

#include <iostream>
#include <stdexcept>
#include <string>
#include <utility>

DataStream ReadHex(const std::string& hex)
{
    if (hex.empty() || hex.size() % 2) throw std::runtime_error("Invalid hex length");
    std::vector<unsigned char> bytes;
    for (size_t i = 0; i < hex.size(); i += 2) {
        const auto high = HexDigit(hex[i]);
        const auto low = HexDigit(hex[i + 1]);
        if (high < 0 || low < 0) throw std::runtime_error("Invalid hex");
        bytes.push_back(static_cast<unsigned char>(high * 16 + low));
    }
    return DataStream{std::span<const unsigned char>{bytes}};
}

ScriptError Check(const CMutableTransaction& transaction, const std::vector<CTxOut>& prevouts, unsigned index, script_verify_flags flags)
{
    const CTransaction tx{transaction};
    PrecomputedTransactionData data;
    data.Init(tx, std::vector<CTxOut>{prevouts});
    TransactionSignatureChecker checker{&tx, index, prevouts[index].nValue, data, MissingDataBehavior::FAIL};
    auto error = SCRIPT_ERR_UNKNOWN_ERROR;
    const auto& input = tx.vin.at(index);
    const bool success = VerifyScript(input.scriptSig, prevouts[index].scriptPubKey, &input.scriptWitness,
                                     flags, checker, &error);
    if (success != (error == SCRIPT_ERR_OK)) throw std::runtime_error("Inconsistent script result");
    return error;
}

void RequireError(ScriptError actual, ScriptError expected, const char* mutation)
{
    if (actual != expected)
        throw std::runtime_error(std::string(mutation) + ": " + ScriptErrorString(actual));
}

int main()
{
    try {
        std::string hex;
        std::cin >> hex;
        auto tx_stream = ReadHex(hex);
        CMutableTransaction tx;
        tx_stream >> TX_WITH_WITNESS(tx);
        if (!tx_stream.empty() || tx.vin.empty() || tx.vout.empty())
            throw std::runtime_error("Expected a complete payment");
        std::vector<CTxOut> prevouts;
        for (size_t i = 0; i < tx.vin.size(); i++) {
            std::cin >> hex;
            auto prevout_stream = ReadHex(hex);
            prevouts.emplace_back();
            prevout_stream >> prevouts.back();
            if (!prevout_stream.empty()) throw std::runtime_error("Invalid prevout");
        }
        CCoinsViewCache coins{&CoinsViewEmpty::Get(), true};
        for (size_t i = 0; i < tx.vin.size(); ++i)
            coins.AddCoin(tx.vin[i].prevout, Coin{prevouts[i], 1, false}, false);
        const CTransaction immutable{tx};
        std::string reason;
        if (!IsStandardTx(immutable, MAX_OP_RETURN_RELAY, true, CFeeRate{DUST_RELAY_TX_FEE}, reason))
            throw std::runtime_error("Nonstandard transaction: " + reason);
        if (!ValidateInputsStandardness(immutable, coins).IsValid() || !IsWitnessStandard(immutable, coins))
            throw std::runtime_error("Nonstandard inputs or witness");
        int checks = 3;
        for (unsigned i = 0; i < tx.vin.size(); ++i) {
            const auto witness = tx.vin[i].scriptWitness.ToVectors();
            if (witness.size() < 3 || witness.back().empty() || witness.back()[0] != 0xc3)
                throw std::runtime_error("Expected a P2MR 0xc2 script witness");
            for (const auto flags : {MANDATORY_SCRIPT_VERIFY_FLAGS, STANDARD_SCRIPT_VERIFY_FLAGS}) {
                RequireError(Check(tx, prevouts, i, flags), SCRIPT_ERR_OK, "Original");
                ++checks;
                auto reject = [&](const CMutableTransaction& altered, const std::vector<CTxOut>& spent, const char* mutation) {
                    if (Check(altered, spent, i, flags) == SCRIPT_ERR_OK)
                        throw std::runtime_error(std::string("Accepted ") + mutation);
                    ++checks;
                };
                auto changed = prevouts;
                ++changed[(i + 1) % tx.vin.size()].nValue;
                reject(tx, changed, "changed prevout amount");
                auto copy = tx;
                ++copy.vout[0].nValue;
                reject(copy, prevouts, "changed payment amount");
                copy = tx;
                auto proof = witness;
                proof.back().back() ^= 1;
                copy.vin[i].scriptWitness = CScriptWitness{proof};
                reject(copy, prevouts, "changed Merkle proof");
                for (size_t j = 0; j + 2 < witness.size(); ++j) {
                    copy = tx;
                    auto stack = witness;
                    stack[j].at(1) ^= 1;
                    copy.vin[i].scriptWitness = CScriptWitness{stack};
                    reject(copy, prevouts, "changed signature");
                    stack.erase(stack.begin() + j);
                    copy.vin[i].scriptWitness = CScriptWitness{stack};
                    reject(copy, prevouts, "missing signature");
                }
                if (witness.size() > 3) {
                    copy = tx;
                    auto stack = witness;
                    std::swap(stack[0], stack[1]);
                    copy.vin[i].scriptWitness = CScriptWitness{stack};
                    reject(copy, prevouts, "reordered signatures");
                }
            }
        }
        std::cout << checks << " checks passed for " << tx.vin.size() << " input(s).\n";
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
