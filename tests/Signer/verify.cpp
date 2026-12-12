#include <crypto/hex_base.h>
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

ScriptError Check(const CMutableTransaction& transaction, const std::vector<CTxOut>& prevouts, unsigned index)
{
    const CTransaction tx{transaction};
    PrecomputedTransactionData data;
    data.Init(tx, std::vector<CTxOut>{prevouts});
    TransactionSignatureChecker checker{&tx, index, prevouts[index].nValue, data, MissingDataBehavior::FAIL};
    auto error = SCRIPT_ERR_UNKNOWN_ERROR;
    const auto& input = tx.vin.at(index);
    const auto flags = SCRIPT_VERIFY_P2SH | SCRIPT_VERIFY_DERSIG | SCRIPT_VERIFY_NULLDUMMY |
        SCRIPT_VERIFY_CHECKLOCKTIMEVERIFY | SCRIPT_VERIFY_CHECKSEQUENCEVERIFY |
        SCRIPT_VERIFY_WITNESS | SCRIPT_VERIFY_TAPROOT | SCRIPT_VERIFY_P2MR | SCRIPT_VERIFY_CHECKSHRINCS |
        SCRIPT_VERIFY_P2MR_TAPSCRIPT | SCRIPT_VERIFY_DISCOURAGE_OP_SUCCESS |
        SCRIPT_VERIFY_DISCOURAGE_UPGRADABLE_TAPROOT_VERSION |
        SCRIPT_VERIFY_DISCOURAGE_UPGRADABLE_WITNESS_PROGRAM;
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
        if (!tx_stream.empty() || tx.vin.size() != 3 || tx.vout.size() != 2)
            throw std::runtime_error("Expected three inputs and two outputs");
        std::vector<CTxOut> prevouts;
        for (size_t i = 0; i < tx.vin.size(); i++) {
            std::cin >> hex;
            auto prevout_stream = ReadHex(hex);
            prevouts.emplace_back();
            prevout_stream >> prevouts.back();
            if (!prevout_stream.empty()) throw std::runtime_error("Invalid prevout");
        }
        int rejected = 0;
        for (unsigned i = 0; i < tx.vin.size(); i++) {
            auto witness = tx.vin[i].scriptWitness.stack;
            const bool hybrid = witness.size() == 4;
            if ((!hybrid && witness.size() != 3) || witness[0].empty() ||
                witness[witness.size() - 2].empty() || witness.back().size() != 33)
                throw std::runtime_error("Expected a depth-one script witness");
            if (hybrid && (witness[0].size() != 5777 || witness[1].size() != 64 || witness[2].size() != 84))
                throw std::runtime_error("Unexpected hybrid witness lengths");
            const auto signature_error = !hybrid && witness[1].back() == OP_CHECKSHRINCS ?
                SCRIPT_ERR_SHRINCS_SIG : SCRIPT_ERR_SCHNORR_SIG;
            RequireError(Check(tx, prevouts, i), SCRIPT_ERR_OK, "Original");
            auto changed = prevouts;
            ++changed[(i + 1) % tx.vin.size()].nValue;
            RequireError(Check(tx, changed, i), signature_error, "Changed prevout amount");
            auto changed_tx = tx;
            ++changed_tx.vout[0].nValue;
            RequireError(Check(changed_tx, prevouts, i), signature_error, "Changed payment amount");
            changed_tx = tx;
            changed_tx.vin[i].scriptWitness.stack.back().back() ^= 1;
            RequireError(Check(changed_tx, prevouts, i), SCRIPT_ERR_WITNESS_PROGRAM_MISMATCH, "Changed Merkle proof");
            rejected += 3;
            if (hybrid) {
                for (int position = 0; position < 2; position++) {
                    changed_tx = tx;
                    changed_tx.vin[i].scriptWitness.stack[position][1] ^= 1;
                    RequireError(Check(changed_tx, prevouts, i), position == 0 ? SCRIPT_ERR_SHRINCS_SIG :
                                 SCRIPT_ERR_SCHNORR_SIG, "Changed hybrid signature");
                    changed_tx = tx;
                    auto& stack = changed_tx.vin[i].scriptWitness.stack;
                    stack.erase(stack.begin() + position);
                    if (Check(changed_tx, prevouts, i) == SCRIPT_ERR_OK)
                        throw std::runtime_error("Accepted a missing hybrid signature");
                }
                changed_tx = tx;
                auto& stack = changed_tx.vin[i].scriptWitness.stack;
                std::swap(stack[0], stack[1]);
                if (Check(changed_tx, prevouts, i) == SCRIPT_ERR_OK)
                    throw std::runtime_error("Accepted reordered hybrid signatures");
                rejected += 5;
            }
        }
        std::cout << "C++ interpreter accepted all three inputs and rejected " << rejected << " mutations.\n";
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
