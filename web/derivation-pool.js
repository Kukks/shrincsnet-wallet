import { derivationWorkerCount, getDerivationAsset } from "./engine.js";

const STARTUP_TIMEOUT = 6_000;
const DERIVATION_TIMEOUT = 8_000;

export function createDerivationPool({ words, id, profile, invoke, signal, getAsset = getDerivationAsset }) {
  if (profile !== "v2" && profile !== "v3" && profile !== "v4") throw new Error("Unsupported derivation profile.");
  let capacity = derivationWorkerCount();
  let closed = false;
  let primaryBusy = false;
  const pending = new Set();
  const cold = [];
  const prepared = [];
  const helpers = new Set();
  const reason = () => signal?.reason ?? new DOMException("Address derivation cancelled.", "AbortError");

  function retire(lane) {
    if (!helpers.delete(lane)) return false;
    clearTimeout(lane.timer);
    lane.worker.terminate();
    return true;
  }

  function close() {
    if (closed) return;
    closed = true;
    words = "";
    signal?.removeEventListener("abort", close);
    for (const lane of helpers) retire(lane);
    for (const job of pending) job.reject(reason());
    pending.clear();
    cold.length = prepared.length = 0;
  }

  async function primary(job) {
    try {
      const result = await invoke(job.request);
      if (pending.delete(job)) job.resolve(result);
    } catch (error) {
      if (pending.delete(job)) job.reject(error);
    }
  }

  function failed(lane) {
    if (!retire(lane)) return;
    if (lane.job) cold.unshift(lane.job);
    pump();
  }

  function post(lane, request, timeout, asset) {
    lane.timer = setTimeout(() => failed(lane), timeout);
    try {
      lane.worker.postMessage({ id: ++lane.sequence, walletId: id, profile, request, asset });
    } catch {
      failed(lane);
    }
  }

  function spawn(asset) {
    const worker = new Worker(new URL("./wallet-worker.js?derive=1", import.meta.url), {
      type: "module", name: "canopy-derivation"
    });
    const lane = { worker, sequence: 0, ready: false };
    helpers.add(lane);
    worker.addEventListener("error", event => {
      event.preventDefault();
      failed(lane);
    });
    worker.addEventListener("messageerror", () => failed(lane));
    worker.addEventListener("message", ({ data }) => {
      if (!helpers.has(lane) || data?.id !== lane.sequence) return;
      const { result } = data;
      if (result?.ok !== true) return failed(lane);
      if (!lane.ready) {
        if (result.profile !== profile || result.id !== id) return failed(lane);
        lane.ready = true;
      } else {
        if (!lane.job) return;
        if (typeof result.cache !== "string" || !result.cache) return failed(lane);
        lane.job.request = { ...lane.job.request, cache: result.cache };
        prepared.push(lane.job);
        lane.job = undefined;
      }
      clearTimeout(lane.timer);
      pump();
    });
    post(lane, { op: "restore", words, profile }, STARTUP_TIMEOUT, asset);
  }

  function pump() {
    if (closed) return;
    if (!primaryBusy && (prepared.length || cold.length)) {
      primaryBusy = true;
      void primary(prepared.shift() ?? cold.shift()).finally(() => {
        primaryBusy = false;
        pump();
      });
    }
    let starting = 0;
    for (const lane of helpers) {
      if (!lane.ready) starting++;
      else if (!lane.job && cold.length) {
        lane.job = cold.shift();
        const { branch, start, count, policy } = lane.job.request;
        post(lane, { op: "addresses", branch, start, count, ...(policy ? { policy } : {}) }, DERIVATION_TIMEOUT);
      }
    }
    const asset = capacity && cold.length > starting ? getAsset() : undefined;
    while (asset && capacity && cold.length > starting) {
      capacity--;
      try {
        spawn(asset);
        starting++;
      } catch {
        capacity = 0;
      }
    }
    if (!capacity) words = "";
  }

  if (signal?.aborted) close();
  else signal?.addEventListener("abort", close, { once: true });

  return {
    derive(request) {
      if (closed) return Promise.reject(reason());
      if (request.op !== "addresses") return Promise.reject(new Error("Expected an address derivation request."));
      return new Promise((resolve, reject) => {
        const job = { request, resolve, reject };
        pending.add(job);
        if (request.cache || request.count === 1) void primary(job);
        else {
          cold.push(job);
          pump();
        }
      });
    },
    close
  };
}
