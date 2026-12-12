import assert from "node:assert/strict";
import test from "node:test";
import { claimTestCoins, getFaucetInfo } from "../web/faucet.js";

const address = "tb1zcunp3f3n66x26ypenyqherzux0shnt5ew0a7m4jm7r6lxsqgrv0s7q6cnx";
const limits = { min_sats: 10_000, max_sats: 100_000_000, default_sats: 10_000_000,
  cooldown_secs: 900, daily_cap_sats: 500_000_000 };
const txid = "23BA".repeat(16);

function mockFaucet(t, handler) {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async (url, opts) => {
    assert.equal(url, "https://mcp.shrincsnet.com/mcp");
    assert.equal(opts.method, "POST");
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.redirect, "error");
    assert.equal(opts.referrerPolicy, "no-referrer");
    assert.equal(opts.headers["MCP-Protocol-Version"], "2025-03-26");
    assert.ok(opts.signal instanceof AbortSignal);
    const request = JSON.parse(opts.body);
    assert.equal(request.method, "tools/call");
    assert.equal(request.jsonrpc, "2.0");
    return handler(request);
  };
}

function toolResult(request, data) {
  return Response.json({ jsonrpc: "2.0", id: request.id, result: {
    content: [{ type: "text", text: JSON.stringify(data) }]
  } });
}

function toolError(request, text) {
  return Response.json({ jsonrpc: "2.0", id: request.id, result: {
    isError: true, content: [{ type: "text", text }]
  } });
}

test("faucet info requests current limits without sending a wallet address", async t => {
  mockFaucet(t, request => {
    assert.deepEqual(request.params, { name: "faucet_info", arguments: {} });
    return toolResult(request, { limits, balance_sats: 12_345_678 });
  });
  assert.deepEqual(await getFaucetInfo(), {
    min: 10_000, max: 100_000_000, defaultSats: 10_000_000, cooldownSeconds: 900,
    dailyCap: 500_000_000, balance: 12_345_678
  });
});

test("faucet claims validate input and submit exactly once during concurrent calls", async t => {
  let claims = 0;
  let respond;
  mockFaucet(t, request => {
    claims++;
    assert.deepEqual(request.params, { name: "faucet_claim", arguments: { address, sats: 10_000_000 } });
    return new Promise(resolve => {
      respond = () => resolve(toolResult(request, { txid }));
    });
  });
  await assert.rejects(claimTestCoins("bc1" + address.slice(3), 10_000), /SHRINCSnet P2MR address/);
  await assert.rejects(claimTestCoins(address.slice(0, -1) + "u", 10_000), /checksum/);
  for (const sats of [9_999, 100_000_001, 10_000.5, "10000"]) {
    await assert.rejects(claimTestCoins(address, sats), /whole number/);
  }
  assert.equal(claims, 0);
  const claim = claimTestCoins(address, 10_000_000);
  await assert.rejects(claimTestCoins(address, 10_000_000), /already in progress/);
  respond();
  assert.equal(await claim, txid.toLowerCase());
  assert.equal(claims, 1);
});

test("cooldowns and disabled claims are shown, and uncertain claims are never retried", async t => {
  let calls = 0;
  mockFaucet(t, request => {
    switch (++calls) {
      case 1: return new Response(null, { status: 429 });
      case 2: return toolError(request, "Faucet cooldown");
      case 3: return toolError(request, "faucet: HTTP 429");
      case 4: return toolResult(request, { txid: "unknown" });
      case 5: return toolResult({ id: request.id + 1 }, { txid });
      case 6: return toolResult(request, { txid, address, sats: 1 });
      case 7: return toolResult(request, { txid, address: address + "q", sats: 10_000_000 });
      case 8: throw new DOMException("Mock timeout", "TimeoutError");
      case 9: return toolError(request, "faucet: MCP claims are not enabled on this host");
      default: assert.fail("Unexpected faucet retry");
    }
  });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(claimTestCoins(address, 10_000_000), /rate-limited/);
  }
  for (let i = 0; i < 5; i++) {
    await assert.rejects(claimTestCoins(address, 10_000_000), /Check Activity before trying again/);
  }
  await assert.rejects(claimTestCoins(address, 10_000_000), /Open the SHRINCSnet faucet/);
  assert.equal(calls, 9);
});

test("invalid faucet limits leave the external link as the fallback", async t => {
  mockFaucet(t, request => toolResult(request, { limits: { ...limits, default_sats: 1 } }));
  await assert.rejects(getFaucetInfo(), /Open the SHRINCSnet faucet/);
});
