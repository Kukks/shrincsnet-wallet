import { faucetUrl } from "./network.js";

const endpoint = "https://mcp.shrincsnet.com/mcp";
const minimumSats = 10_000;
const maximumSats = 100_000_000;
let requestId = 0;
let claiming = false;

const rateLimitMessage = "The faucet has rate-limited this request. Wait for the cooldown and try again.";
const unavailableMessage = "The faucet is unavailable in Canopy. Open the SHRINCSnet faucet to try there.";
const unconfirmedMessage = "Canopy could not confirm the faucet request. Check Activity before trying again.";

function isRateLimit(value) {
  return typeof value === "string" &&
    /rate.limit|too many requests|too soon|cooldown|daily (?:cap|limit)|quota|\b429\b/i.test(value);
}

function faucetError(detail, failureMessage) {
  if (isRateLimit(detail)) return new Error(rateLimitMessage);
  if (typeof detail === "string" && detail.includes("MCP claims are not enabled")) {
    return new Error(unavailableMessage);
  }
  return new Error(failureMessage);
}

async function callFaucet(name, args, isClaim) {
  const failureMessage = isClaim ? unconfirmedMessage : unavailableMessage;
  const id = ++requestId;
  let response, envelope;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-03-26"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(isClaim ? 25_000 : 12_000)
    });
  } catch {
    throw new Error(failureMessage);
  }
  if (response.status === 429) throw new Error(rateLimitMessage);
  if (!response.ok) throw new Error(failureMessage);
  try {
    envelope = await response.json();
  } catch {
    throw new Error(failureMessage);
  }
  if (envelope?.jsonrpc !== "2.0" || envelope.id !== id) throw new Error(failureMessage);
  const result = envelope.result;
  const content = result?.content?.[0];
  if (envelope.error || result?.isError) {
    throw faucetError(envelope.error?.message ?? content?.text, failureMessage);
  }
  if (content?.type !== "text" || typeof content.text !== "string") throw new Error(failureMessage);

  let data;
  try {
    data = JSON.parse(content.text);
  } catch {
    throw new Error(failureMessage);
  }
  if (data?.error) {
    throw faucetError(data.error, failureMessage);
  }
  return data;
}

function integer(value, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export async function getFaucetInfo() {
  const data = await callFaucet("faucet_info", {}, false);
  const { min_sats: min, max_sats: max, default_sats: defaultSats, cooldown_secs: cooldownSeconds,
    daily_cap_sats: dailyCap } = data?.limits ?? {};
  if (!integer(min, minimumSats, maximumSats) || !integer(max, min, maximumSats) ||
      !integer(defaultSats, min, max) || !integer(cooldownSeconds, 0) || !integer(dailyCap, max)) {
    throw new Error(unavailableMessage);
  }
  const balance = integer(data.balance_sats, 0) ? data.balance_sats : undefined;
  return { min, max, defaultSats, cooldownSeconds, dailyCap, balance };
}

export async function claimTestCoins(address, sats) {
  faucetUrl(address);
  if (!integer(sats, minimumSats, maximumSats)) {
    throw new Error("Choose a whole number between 10,000 and 100,000,000 sats.");
  }
  if (claiming) throw new Error("A faucet request is already in progress.");
  claiming = true;
  try {
    const data = await callFaucet("faucet_claim", { address, sats }, true);
    if (typeof data?.txid !== "string" || !/^[0-9a-f]{64}$/i.test(data.txid) ||
        (Object.hasOwn(data, "address") && data.address !== address) ||
        (Object.hasOwn(data, "sats") && data.sats !== sats)) {
      throw new Error(unconfirmedMessage);
    }
    return data.txid.toLowerCase();
  } finally {
    claiming = false;
  }
}
