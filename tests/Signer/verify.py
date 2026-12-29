import copy
from functools import lru_cache
import subprocess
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

from test_framework import p521

def p521_derive_public(seed, path, branch, index):
    stream = p521.expand("hd/master", 130, seed)
    secret = int.from_bytes(stream[:66], "big") % p521.N
    for step in (*(hardened + x for x in path), branch, index):
        key = secret.to_bytes(66, "big")
        hard = step >= hardened
        stream = p521.expand("hd/hardened" if hard else "hd/normal", 130,
                            stream[66:], key if hard else p521.pubkey_gen(key), step.to_bytes(4, "big"))
        secret = (secret + int.from_bytes(stream[:66], "big")) % p521.N
        assert secret != 0
    return p521.pubkey_gen(secret.to_bytes(66, "big"))

def mac(key, data):
    return hmac.digest(key, data, "sha512")

def compressed(secret):
    xonly, negated = compute_xonly_pubkey(secret)
    return bytes([3 if negated else 2]) + xonly

@lru_cache(maxsize=None)
def shrincs_public(seed, purpose, branch, index):
    node = mac(b"Bitcoin SHRINCS seed", seed)
    shrincs_path = (360, 1, purpose, branch, index)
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

def keys(seed, purpose, branch, index):
    return (compressed(schnorr_child(seed, (1212433201, 1, 0, purpose), branch, index)[:32])[1:],
            p521_derive_public(seed, (1212433201, 1, 4, purpose), branch, index),
            shrincs_public(seed, purpose, branch, index))

@lru_cache(maxsize=None)
def derive_output(seed, branch, index):
    schnorr, curve, shrincs = keys(seed, 1858, branch, index)
    both, second, pq = keys(seed, 1859, branch, index)
    assert schnorr != both and curve != second and shrincs != pq
    scripts = {
        "schnorr": b"\x20" + schnorr + b"\xac",
        "p521": b"\x42" + curve + b"\xac",
        "shrincs": b"\x30" + shrincs + b"\xac",
        "schnorr-p521-shrincs": b"\x20" + both + b"\xad\x42" + second + b"\xad\x30" + pq + b"\xac",
    }
    nodes = [tagged(b"TapLeaf", bytes([0xc2, len(script)]) + script) for script in scripts.values()]
    while len(nodes) > 1:
        nodes = [tagged(b"TapBranch", b"".join(sorted(nodes[i:i + 2]))) for i in range(0, len(nodes), 2)]
    root = nodes[0]
    return {"branch": branch, "index": index, "address": encode_segwit_address("tb", 2, root),
            "root": root.hex(), "scripts": {mode: script.hex() for mode, script in scripts.items()}}

def verify_input(tx, prevouts, input_index, expected, required_mode=None):
    prevout = prevouts[input_index]
    assert bytes(prevout.scriptPubKey) == b"\x52\x20" + bytes.fromhex(expected["root"])
    *signatures, script, control = tx.wit.vtxinwit[input_index].scriptWitness.stack
    script_mode = next((mode for mode, hex_script in expected["scripts"].items() if bytes.fromhex(hex_script) == script), None)
    assert script_mode is not None
    if required_mode is not None:
        assert script_mode == required_mode
    node = tagged(b"TapLeaf", bytes([0xc2, len(script)]) + script)
    assert control[0] == 0xc3 and len(control) == 65
    for start in range(1, len(control), 32):
        node = tagged(b"TapBranch", b"".join(sorted([node, control[start:start + 32]])))
    assert node.hex() == expected["root"]

    checks = []
    offset = 0
    while offset < len(script):
        size = script[offset]
        key, opcode = script[offset + 1:offset + 1 + size], script[offset + 1 + size]
        offset += size + 2
        # The script checks its first key against the top of the stack, which is the last signature.
        signature = signatures[-1 - len(checks)]
        assert opcode == (0xac if offset == len(script) else 0xad)
        if size == 48:
            depth = 255 - signature[0]
            assert len(signature) == (5777 if not depth else 531 + (min(depth, 32) + 7) // 8 + 16 * depth)
            checks.append((3, lambda message, k=key, s=signature: shrincs_verify(message, s, b"bitcoin/tapscript", k)))
        elif size == 66:
            assert len(signature) == 132
            checks.append((4, lambda message, k=key, s=signature: p521.verify(message, k, s)))
        else:
            assert size == 32 and len(signature) == 64
            checks.append((0, lambda message, k=key, s=signature: verify_schnorr(k, s, message)))
    assert len(checks) == len(signatures) == script_mode.count("-") + 1

    def digest(transaction, outputs, key_version):
        return TaprootSignatureHash(transaction, outputs, 0, input_index, scriptpath=True,
                                    leaf_script=script, leaf_ver=0xc2, key_version=key_version, codeseparator_pos=0xffffffff)

    changed = copy.deepcopy(tx)
    changed.vout[0].nValue += 1
    changed_prevouts = copy.deepcopy(prevouts)
    changed_prevouts[input_index].nValue += 1
    for key_version, verify in checks:
        assert verify(digest(tx, prevouts, key_version))
        assert not verify(digest(changed, prevouts, key_version))
        assert not verify(digest(tx, changed_prevouts, key_version))

words = "abandon " * 11 + "about"
seed = pbkdf2_hmac("sha512", words.encode(), b"mnemonic", 2048)
outputs = [derive_output(seed, branch, index) for branch, index in [(0, 0), (0, 1), (1, 0), (1, 1)]]
if sys.argv[2] == "--recovery":
    print(json.dumps({"words": words, "outputs": outputs}, indent=2))
    sys.exit(0)

assert outputs == json.loads(Path(__file__).with_name("recovery.json").read_text())["outputs"]
vectors = json.loads(Path(sys.argv[2]).read_text())
for vector in vectors:
    tx = decode(CTransaction, vector["hex"])
    prevouts = [decode(CTxOut, item) for item in vector["prevouts"]]
    assert len(prevouts) == len(tx.vin) == len(vector["inputs"])
    assert tx.get_vsize() == vector["vsize"]
    budget = vector.get("maxVsize", vector["vsize"])
    assert tx.get_vsize() <= budget
    assert sum(o.nValue for o in prevouts) - sum(o.nValue for o in tx.vout) == budget * 2
    if "maxVsize" in vector:
        lengths = [len(item.scriptWitness.stack[0]) for item in tx.wit.vtxinwit]
        assert all(548 <= size <= 1031 for size in lengths)
        assert (tx.get_weight() + sum(1031 - size for size in lengths) + 3) // 4 == budget
    for i, coin in enumerate(vector["inputs"]):
        expected = derive_output(seed, coin["branch"], coin["index"])
        verify_input(tx, prevouts, i, expected, vector["mode"])
    if len(tx.vout) == 2:
        assert bytes(tx.vout[1].scriptPubKey) == b"\x52\x20" + bytes.fromhex(outputs[2 + vector.get("changeIndex", 1)]["root"])
    print(vector["mode"], tx.get_vsize(), "vB verified")
    if len(sys.argv) > 3:
        subprocess.run([sys.argv[3]], input="\n".join([vector["hex"], *vector["prevouts"]]) + "\n",
                       text=True, check=True)
