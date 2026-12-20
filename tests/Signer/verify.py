import copy
from functools import lru_cache
import hashlib
from hashlib import pbkdf2_hmac, sha256
import hmac
from io import BytesIO
import json
from pathlib import Path
import struct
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

# Minimal Python reference for bip-p521-schnorr / libp521/v4, used only by this offline verifier.
P521_P = (1 << 521) - 1
P521_N = int(
    "01ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
    "fa51868783bf2f966b7fcc0148f709a5d03bb5c9b8899c47aebb6fb71e91386409", 16)
P521_B = int(
    "0051953eb9618e1c9a1f929a21a0b68540eea2da725b99b315f3b8b489918ef109"
    "e156193951ec7e937b1652c0bd3bb1bf073573df883d2c34f1ef451fd46b503f00", 16)
P521_G = (
    int("00c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3d"
        "baa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a429bf97e7e31c2e5bd66", 16),
    int("011839296a789a3bc0045c8a5fb42c7d1bd998f54449579b446817afbd17273e66"
        "2c97ee72995ef42640c550b9013fad0761353c7086a272c24088be94769fd16650", 16),
    1,
)

def p521_double(point):
    x, y, z = point
    if z == 0 or y == 0:
        return (0, 1, 0)
    delta = z * z % P521_P
    gamma = y * y % P521_P
    beta = x * gamma % P521_P
    alpha = 3 * ((x - delta) * (x + delta) % P521_P) % P521_P
    x3 = (alpha * alpha - 8 * beta) % P521_P
    z3 = ((y + z) * (y + z) - gamma - delta) % P521_P
    y3 = (alpha * (4 * beta - x3) - 8 * gamma * gamma) % P521_P
    return (x3, y3, z3)

def p521_add_affine(point, x2, y2):
    x1, y1, z1 = point
    if z1 == 0:
        return (x2 % P521_P, y2 % P521_P, 1)
    z1z1 = z1 * z1 % P521_P
    u2 = x2 * z1z1 % P521_P
    s2 = y2 * z1 * z1z1 % P521_P
    h = (u2 - x1) % P521_P
    r = (s2 - y1) % P521_P
    if h == 0:
        return p521_double(point) if r == 0 else (0, 1, 0)
    hh = h * h % P521_P
    hhh = hh * h % P521_P
    v = x1 * hh % P521_P
    x3 = (r * r - hhh - 2 * v) % P521_P
    y3 = (r * (v - x3) - y1 * hhh) % P521_P
    z3 = z1 * h % P521_P
    return (x3, y3, z3)

def p521_scalar_mult(scalar, point):
    if scalar == 0 or point[2] == 0:
        return (0, 1, 0)
    x, y, z = point
    if z != 1:
        inverse = pow(z, P521_P - 2, P521_P)
        x, y = x * inverse * inverse % P521_P, y * inverse * inverse * inverse % P521_P
    result = (0, 1, 0)
    for bit in bin(scalar)[2:]:
        result = p521_double(result)
        if bit == "1":
            result = p521_add_affine(result, x, y)
    return result

def p521_affine(point):
    if point[2] == 0:
        return None
    inverse = pow(point[2], P521_P - 2, P521_P)
    inverse2 = inverse * inverse % P521_P
    return (point[0] * inverse2 % P521_P, point[1] * inverse2 * inverse % P521_P)

def p521_encode(point):
    x, y = p521_affine(point)
    return (x + ((y & 1) << 527)).to_bytes(66, "big")

def p521_decode(encoded):
    if len(encoded) != 66 or encoded[0] & 0x7e:
        return None
    x = int.from_bytes(encoded, "big") % (1 << 527)
    if x >= P521_P:
        return None
    c = (pow(x, 3, P521_P) - 3 * x + P521_B) % P521_P
    y = pow(c, (P521_P + 1) // 4, P521_P)
    if y * y % P521_P != c:
        return None
    parity = encoded[0] >> 7
    if (y & 1) != parity:
        if y == 0:
            return None
        y = P521_P - y
    return (x, y, 1)

def p521_frame(value):
    return struct.pack(">Q", len(value)) + value

def p521_expand(size, tag, *parts):
    transcript = (p521_frame(b"libp521/v4") + p521_frame(b"SHAKE256") + p521_frame(tag) +
                  struct.pack(">Q", size) + b"".join(p521_frame(part) for part in parts))
    return hashlib.shake_256(transcript).digest(size)

def p521_hash_to_scalar(tag, *parts):
    return int.from_bytes(p521_expand(66, tag, *parts), "big") % P521_N

def p521_public(secret):
    return p521_encode(p521_scalar_mult(secret, P521_G))

def p521_verify(public_key, message, signature):
    if len(public_key) != 66 or len(signature) != 132:
        return False
    public_point = p521_decode(public_key)
    nonce_point = p521_decode(signature[:66])
    if public_point is None or nonce_point is None:
        return False
    s = int.from_bytes(signature[66:], "big")
    if s >= P521_N:
        return False
    e = p521_hash_to_scalar(b"schnorr/challenge", signature[:66], public_key, message)
    left = p521_scalar_mult(s, P521_G)
    right = p521_add_affine(p521_scalar_mult(e, public_point), nonce_point[0], nonce_point[1])
    return p521_affine(left) == p521_affine(right)

def p521_derive_child(secret, chain_code, index, is_hardened):
    tag = b"hd/hardened" if is_hardened else b"hd/normal"
    key_part = secret.to_bytes(66, "big") if is_hardened else p521_public(secret)
    stream = p521_expand(130, tag, chain_code, key_part,
                         (index | hardened if is_hardened else index).to_bytes(4, "big"))
    child = (secret + int.from_bytes(stream[:66], "big")) % P521_N
    assert child != 0
    return child, stream[66:]

def p521_derive_public(seed, account_path, branch, index):
    stream = p521_expand(130, b"hd/master", seed)
    secret = int.from_bytes(stream[:66], "big") % P521_N
    chain_code = stream[66:]
    for step in account_path:
        secret, chain_code = p521_derive_child(secret, chain_code, step, True)
    secret, chain_code = p521_derive_child(secret, chain_code, branch, False)
    secret, _ = p521_derive_child(secret, chain_code, index, False)
    return p521_public(secret)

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
    purpose = 1851 if profile == "v3" else 1852 if profile == "v4" else 1850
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
    if profile == "v4":
        p521_path = (1212433201, 1, 4, purpose)
        prefix = bytes([66]) + p521_derive_public(seed, p521_path, branch, index) + b"\xad"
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
    if profile == "v4":
        output["p521Path"] = f"{format_path(p521_path)}/{branch}/{index}"
    return output

def derive_registry_output(seed, policy, branch, index):
    purpose = {"v4": 1852, "v5": 1853, "v6": 1854, "v7": 1855}[policy]
    schnorr_path = (1212433201, 1, 0, purpose)
    p521_path = (1212433201, 1, 4, purpose)
    def hardened_path(path):
        return "m/" + "/".join(f"{step}'" for step in path)
    child = schnorr_child(seed, schnorr_path, branch, index)
    schnorr = compressed(child[:32])[1:]
    shrincs = shrincs_public(seed, schnorr_path, branch, index, policy)
    p521 = p521_derive_public(seed, p521_path, branch, index)
    scripts = {
        "schnorr": b"\x20" + schnorr + b"\xac",
        "schnorr-shrincs": b"\x20" + schnorr + b"\xad\x30" + shrincs + b"\xd2",
        "p521-shrincs": bytes([66]) + p521 + b"\xad\x30" + shrincs + b"\xd2",
    }
    modes = {
        "v4": ["schnorr", "p521-shrincs"],
        "v5": ["p521-shrincs"],
        "v6": ["schnorr-shrincs", "p521-shrincs"],
        "v7": ["schnorr-shrincs"],
    }[policy]
    leaves = [tagged(b"TapLeaf", bytes([0xc0, len(scripts[mode])]) + scripts[mode]) for mode in modes]
    root = leaves[0] if len(leaves) == 1 else tagged(b"TapBranch", b"".join(sorted(leaves)))
    return {
        "branch": branch,
        "index": index,
        "policy": policy,
        "address": encode_segwit_address("tb", 2, root),
        "root": root.hex(),
        "schnorrPath": f"{hardened_path(schnorr_path)}/{branch}/{index}",
        "p521Path": f"{hardened_path(p521_path)}/{branch}/{index}",
        "shrincsPath": f"m/360'/1'/{purpose}'/{branch}'/{index}'",
        "scripts": {mode: scripts[mode].hex() for mode in modes},
    }

def verify_registry_input(tx, prevouts, input_index, expected, required_mode=None):
    prevout = prevouts[input_index]
    assert bytes(prevout.scriptPubKey) == b"\x52\x20" + bytes.fromhex(expected["root"])
    *signatures, script, control = tx.wit.vtxinwit[input_index].scriptWitness.stack
    script_mode = next((mode for mode, hex_script in expected["scripts"].items() if bytes.fromhex(hex_script) == script), None)
    assert script_mode is not None
    if required_mode is not None:
        assert script_mode == required_mode
    leaf = tagged(b"TapLeaf", bytes([0xc0, len(script)]) + script)
    if len(expected["scripts"]) == 1:
        assert control == b"\xc1" and leaf.hex() == expected["root"]
    else:
        assert len(control) == 33 and control[0] == 0xc1
        root = tagged(b"TapBranch", b"".join(sorted([leaf, control[1:]])))
        assert root.hex() == expected["root"]

    checks = []
    if script_mode == "p521-shrincs":
        assert len(signatures) == 2 and len(signatures[0]) == 5777 and signatures[0][0] == 255
        assert len(signatures[1]) == 132 and script[67] == 0xad and script[68] == 48 and script[-1] == 0xd2
        checks.append((3, lambda message: shrincs_verify(message, signatures[0], b"bitcoin/tapscript", script[69:-1])))
        checks.append((4, lambda message: p521_verify(script[1:67], message, signatures[1])))
    elif script_mode == "schnorr-shrincs":
        assert len(signatures) == 2 and len(signatures[0]) == 5777 and signatures[0][0] == 255
        assert len(signatures[1]) == 64 and script[33] == 0xad and script[34] == 48 and script[-1] == 0xd2
        checks.append((3, lambda message: shrincs_verify(message, signatures[0], b"bitcoin/tapscript", script[35:-1])))
        checks.append((0, lambda message: verify_schnorr(script[1:33], signatures[1], message)))
    else:
        assert script_mode == "schnorr" and len(signatures) == 1 and len(signatures[0]) == 64
        checks.append((0, lambda message: verify_schnorr(script[1:33], signatures[0], message)))

    def digest(transaction, outputs, key_version):
        return TaprootSignatureHash(transaction, outputs, 0, input_index, scriptpath=True,
                                    leaf_script=script, leaf_ver=0xc0, key_version=key_version, codeseparator_pos=0xffffffff)

    changed = copy.deepcopy(tx)
    changed.vout[0].nValue += 1
    changed_prevouts = copy.deepcopy(prevouts)
    changed_prevouts[input_index].nValue += 1
    for key_version, verify in checks:
        assert verify(digest(tx, prevouts, key_version))
        assert not verify(digest(changed, prevouts, key_version))
        assert not verify(digest(tx, changed_prevouts, key_version))

def verify_registry_transaction(seed, transaction_hex, prevout_hex, inputs, change_policy, label):
    tx = decode(CTransaction, transaction_hex)
    prevouts = [decode(CTxOut, item) for item in prevout_hex]
    assert len(prevouts) == len(tx.vin) == len(inputs) and len(tx.vout) == 2
    assert sum(output.nValue for output in prevouts) - sum(output.nValue for output in tx.vout) == 2 * tx.get_vsize()
    change = derive_registry_output(seed, change_policy, 1, 1)
    assert bytes(tx.vout[1].scriptPubKey) == b"\x52\x20" + bytes.fromhex(change["root"])
    expected_inputs = [(policy, index, mode, derive_registry_output(seed, policy, 0, index))
                       for policy, index, mode in inputs]
    matched = set()
    for input_index, prevout in enumerate(prevouts):
        script = bytes(prevout.scriptPubKey)
        assert len(script) == 34 and script[:2] == b"\x52\x20"
        root = script[2:].hex()
        match = next(((policy, index, mode, expected) for policy, index, mode, expected in expected_inputs
                      if expected["root"] == root and (policy, index) not in matched), None)
        assert match is not None
        policy, index, mode, expected = match
        verify_registry_input(tx, prevouts, input_index, expected, mode)
        matched.add((policy, index))
    assert len(matched) == len(expected_inputs)
    print(f"Canopy policy registry {label}: verified keys, proofs, signatures, change and exact fee.")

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
            assert len(sig) == 5777 and sig[0] == 255
            if profile == "v4":
                assert len(script) == 118 and script[0] == 66 and script[67] == 0xad and script[68] == 48
                assert script[-1] == 0xd2
                pq_key = script[69:-1]
            else:
                start = 35 if hybrid or profile == "v1" else 1
                assert script[start - 1] == 48 and script[-1] == 0xd2 and len(script) == start + 49
                pq_key = script[start:-1]
            tests.append((3, lambda message: shrincs_verify(message, sig, b"bitcoin/tapscript", pq_key)))
        if profile == "v4" and hybrid:
            assert len(signatures[1]) == 132
            p521_key = script[1:67]
            tests.append((4, lambda message: p521_verify(p521_key, message, signatures[1])))
        elif hybrid:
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

    if len(sys.argv) > 3 and profile != "v4":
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
    if profile in ("v2", "v3", "v4"):
        keys = [output["shrincsScript"][-98:-2] for output in recovery["outputs"]]
        assert len(set(keys)) == len(keys)
    if profile == "v3":
        keys = [output["schnorrScript"][2:66] for output in recovery["outputs"]]
        keys += [output["shrincsScript"][2:66] for output in recovery["outputs"]]
        assert len(set(keys)) == len(keys)
    if profile == "v4":
        assert all(len(output["shrincsScript"]) == 236 and output["shrincsScript"].startswith("42")
                   for output in recovery["outputs"])
        keys = [output["schnorrScript"][2:66] for output in recovery["outputs"]]
        keys += [output["shrincsScript"][2:134] for output in recovery["outputs"]]
        keys += [output["shrincsScript"][138:-2] for output in recovery["outputs"]]
        assert len(set(keys)) == len(keys)
        assert all(p521_decode(bytes.fromhex(output["shrincsScript"][2:134])) is not None
                   for output in recovery["outputs"])

    def address(branch, index):
        return derive_output(seed, profile, branch, index)["address"]

    assert address(0, 0) == fixture["firstReceive"]
    assert [address(0, index) for index in (10, 11)] == fixture["receive"]
    assert [address(1, index) for index in (0, 1)] == fixture["change"]
    print(f"Canopy {profile}: independently derived five outputs from the public recovery phrase.")
    coins = {(coin["txid"], coin["vout"]): coin for coin in fixture["coins"]}
    assert [vector["mode"] for vector in fixture["vectors"]] == [
        "schnorr", "hybrid" if profile in ("v3", "v4") else "shrincs"]
    for vector in fixture["vectors"]:
        verify_transaction(seed, profile, vector, coins)

if not __debug__:
    raise RuntimeError("Run without -O so the verification assertions are enabled.")

if sys.argv[2] in ("--recovery-v2", "--recovery-v3", "--recovery-v4"):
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
    if "hashstone" in fixture:
        verify_profile(seed, words, "v4", fixture["hashstone"])
    if "registry" in fixture:
        registry = fixture["registry"]
        for policy in ("v4", "v5", "v6", "v7"):
            expected = derive_registry_output(seed, policy, 0, 10)
            assert registry["addresses"][policy] == expected["address"]
        assert registry["recoveryV5Address"] == derive_registry_output(seed, "v5", 0, 0)["address"]
        verify_registry_transaction(
            seed, registry["mixedTransaction"], registry["mixedPrevouts"],
            [("v4", 10, "p521-shrincs"), ("v5", 10, "p521-shrincs"),
             ("v6", 10, "p521-shrincs"), ("v7", 10, "schnorr-shrincs")],
            "v6", "mixed v4-v7")
        verify_registry_transaction(
            seed, registry["v5Transaction"], [registry["v5Prevout"]],
            [("v5", 10, "p521-shrincs")], "v5", "v5")
        verify_registry_transaction(
            seed, registry["v7Transaction"], [registry["v7Prevout"]],
            [("v7", 10, "schnorr-shrincs")], "v7", "v7")
