import copy
from functools import lru_cache
from hashlib import pbkdf2_hmac, sha256
import hmac
from io import BytesIO
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(sys.argv[1]) / "test" / "functional"))
from test_framework.crypto.shrincs import shrincs_keygen, shrincs_verify
from test_framework.key import ORDER, compute_xonly_pubkey, verify_schnorr
from test_framework.messages import CTransaction, CTxOut
from test_framework.script import TaprootSignatureHash
from test_framework.segwit_addr import encode_segwit_address

def decode(kind, hex_string):
    stream = BytesIO(bytes.fromhex(hex_string))
    result = kind()
    result.deserialize(stream)
    assert not stream.read()
    return result

def tagged(label, payload):
    prefix = sha256(label).digest()
    return sha256(prefix + prefix + payload).digest()

hardened = 1 << 31

def mac(key, data):
    return hmac.digest(key, data, "sha512")

def compressed(secret):
    xonly, negated = compute_xonly_pubkey(secret)
    return bytes([3 if negated else 2]) + xonly

@lru_cache(maxsize=None)
def shrincs_public(seed, path, branch, index, profile):
    node = mac(b"Bitcoin SHRINCS seed", seed)
    shrincs_path = (*path, branch, 0) if profile == "v1" else (360, 1, path[-1], branch, index)
    for step in shrincs_path:
        node = mac(node[32:], b"\x00" + node[:32] + (step + hardened).to_bytes(4, "big"))
    key_seed = mac(b"Bitcoin SHRINCS keygen", node[:32])[:48]
    return shrincs_keygen(key_seed, b"\x00\x1f")[1]

def schnorr_child(seed, path, branch, index):
    child = mac(b"Bitcoin seed", seed)
    for step in (*(hardened + x for x in path), branch, index):
        parent = child[:32]
        public_or_secret = b"\x00" + parent if step >= hardened else compressed(parent)
        derive = mac(child[32:], public_or_secret + step.to_bytes(4, "big"))
        tweak = int.from_bytes(derive[:32], "big")
        assert tweak < ORDER
        secret = (int.from_bytes(parent, "big") + tweak) % ORDER
        assert secret != 0
        child = secret.to_bytes(32, "big") + derive[32:]
    return child

@lru_cache(maxsize=None)
def derive_output(seed, profile, branch, index):
    purpose = 1851 if profile == "v3" else 1850
    path = (1212433201, 1, 2 if profile == "v1" else 0, purpose)
    child = schnorr_child(seed, path, branch, index)
    normal = b"\x20" + compressed(child[:32])[1:] + b"\xac"
    prefix = b""
    if profile == "v1":
        prefix = b"\x20" + sha256(child[32:]).digest() + b"\x75"
    if profile == "v3":
        hybrid_path = (1212433201, 1, 1, purpose)
        hybrid_child = schnorr_child(seed, hybrid_path, branch, index)
        prefix = b"\x20" + compressed(hybrid_child[:32])[1:] + b"\xad"
    pq = prefix + b"\x30" + shrincs_public(seed, path, branch, 0 if profile == "v1" else index, profile) + b"\xd2"
    leaf_hashes = [tagged(b"TapLeaf", bytes([0xc0, len(script)]) + script) for script in (normal, pq)]
    root = tagged(b"TapBranch", b"".join(sorted(leaf_hashes)))
    def format_path(path):
        return "m/" + "/".join(f"{step}'" for step in path)

    account = format_path(path)
    output = {
        "branch": branch,
        "index": index,
        "schnorrPath": f"{account}/{branch}/{index}",
        "shrincsPath": f"{account}/{branch}'/0'" if profile == "v1" else f"m/360'/1'/{purpose}'/{branch}'/{index}'",
        "address": encode_segwit_address("tb", 2, root),
        "root": root.hex(),
        "schnorrScript": normal.hex(),
        "shrincsScript": pq.hex(),
    }
    if profile == "v3":
        output["hybridSchnorrPath"] = f"{format_path(hybrid_path)}/{branch}/{index}"
    return output

def verify_transaction(seed, profile, vector, coins):
    tx = decode(CTransaction, vector["transaction"])
    prevouts = [decode(CTxOut, item) for item in vector["prevouts"]]
    hybrid = vector["mode"] == "hybrid"
    pq = hybrid or vector["mode"] == "shrincs"
    assert len(prevouts) == len(tx.vin) == 3 and len(tx.vout) == 2
    assert sum(o.nValue for o in prevouts) - sum(o.nValue for o in tx.vout) == 2 * tx.get_vsize()
    assert bytes(tx.vout[1].scriptPubKey) == b"\x52\x20" + bytes.fromhex(derive_output(seed, profile, 1, 1)["root"])
    for i, prevout in enumerate(prevouts):
        *signatures, script, control = tx.wit.vtxinwit[i].scriptWitness.stack
        assert len(signatures) == (2 if hybrid else 1)
        sig = signatures[0]
        outpoint = tx.vin[i].prevout
        coin = coins[(f"{outpoint.hash:064x}", outpoint.n)]
        expected = derive_output(seed, profile, coin["branch"], coin["index"])
        assert bytes(prevout.scriptPubKey) == b"\x52\x20" + bytes.fromhex(expected["root"])
        assert script.hex() == expected["shrincsScript" if pq else "schnorrScript"]
        assert prevout.nValue == coin["value"]
        assert len(control) == 33 and control[0] == 0xc1
        leaf = tagged(b"TapLeaf", bytes([0xc0, len(script)]) + script)
        root = tagged(b"TapBranch", b"".join(sorted([leaf, control[1:]])))
        assert bytes(prevout.scriptPubKey) == b"\x52\x20" + root
        tests = []
        if pq:
            start = 35 if hybrid or profile == "v1" else 1
            assert script[start - 1] == 48 and script[-1] == 0xd2 and len(script) == start + 49
            assert len(sig) == 5777 and sig[0] == 255
            pq_key = script[start:-1]
            tests.append((3, lambda message: shrincs_verify(message, sig, b"bitcoin/tapscript", pq_key)))
        if hybrid:
            assert script[0] == 32 and script[33] == 0xad and len(signatures[1]) == 64
            tests.append((0, lambda message: verify_schnorr(script[1:33], signatures[1], message)))
        elif not pq:
            assert len(script) == 34 and script[0] == 32 and script[-1] == 0xac
            assert len(sig) == 64
            tests.append((0, lambda message: verify_schnorr(script[1:-1], sig, message)))

        def digest(transaction, outputs, key_version):
            return TaprootSignatureHash(transaction, outputs, 0, i, scriptpath=True,
                                        leaf_script=script, leaf_ver=0xc0, key_version=key_version, codeseparator_pos=0xffffffff)

        changed = copy.deepcopy(tx)
        changed.vout[0].nValue += 1
        changed_prevouts = copy.deepcopy(prevouts)
        changed_prevouts[(i + 1) % len(prevouts)].nValue += 1
        for key_version, verify in tests:
            assert verify(digest(tx, prevouts, key_version))
            assert not verify(digest(changed, prevouts, key_version))
            assert not verify(digest(tx, changed_prevouts, key_version))
    print(f"Canopy {profile} {vector['mode']}: verified three input keys, proofs, signatures, change and exact fee. Rejected each amount mutation.")

    if len(sys.argv) > 3:
        import subprocess
        subprocess.run(
            [sys.argv[3]],
            input="\n".join([vector["transaction"], *vector["prevouts"]]),
            text=True,
            check=True,
        )

def verify_profile(seed, words, profile, fixture):
    recovery = json.loads(Path(__file__).with_name(f"recovery-{profile}.json").read_text(encoding="utf-8"))
    assert recovery["profile"] == f"Canopy {profile}" and recovery["mnemonic"] == words
    for output in recovery["outputs"]:
        assert derive_output(seed, profile, output["branch"], output["index"]) == output
    if profile in ("v2", "v3"):
        keys = [output["shrincsScript"][-98:-2] for output in recovery["outputs"]]
        assert len(set(keys)) == len(keys)
    if profile == "v3":
        keys = [output["schnorrScript"][2:66] for output in recovery["outputs"]]
        keys += [output["shrincsScript"][2:66] for output in recovery["outputs"]]
        assert len(set(keys)) == len(keys)

    def address(branch, index):
        return derive_output(seed, profile, branch, index)["address"]

    assert address(0, 0) == fixture["firstReceive"]
    assert [address(0, index) for index in (10, 11)] == fixture["receive"]
    assert [address(1, index) for index in (0, 1)] == fixture["change"]
    print(f"Canopy {profile}: independently derived five outputs from the public recovery phrase.")
    coins = {(coin["txid"], coin["vout"]): coin for coin in fixture["coins"]}
    assert [vector["mode"] for vector in fixture["vectors"]] == ["schnorr", "hybrid" if profile == "v3" else "shrincs"]
    for vector in fixture["vectors"]:
        verify_transaction(seed, profile, vector, coins)

if not __debug__:
    raise RuntimeError("Run without -O so the verification assertions are enabled.")

if sys.argv[2] in ("--recovery-v2", "--recovery-v3"):
    profile = sys.argv[2].removeprefix("--recovery-")
    words = "abandon " * 11 + "about"
    seed = pbkdf2_hmac("sha512", words.encode(), b"mnemonic", 2048)
    print(json.dumps({
        "profile": f"Canopy {profile}",
        "mnemonic": words,
        "outputs": [derive_output(seed, profile, branch, index)
                    for branch, index in ((0, 0), (0, 10), (0, 11), (1, 0), (1, 1))],
    }, indent=2))
else:
    fixture = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8-sig"))
    words = fixture["words"]
    seed = pbkdf2_hmac("sha512", words.encode(), b"mnemonic", 2048)
    verify_profile(seed, words, "v1", fixture)
    if "perAddress" in fixture:
        verify_profile(seed, words, "v2", fixture["perAddress"])
    if "hybrid" in fixture:
        verify_profile(seed, words, "v3", fixture["hybrid"])
