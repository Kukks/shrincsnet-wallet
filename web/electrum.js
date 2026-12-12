export const ELECTRUM_URL = "wss://shrincsnet.com/electrum-websocket";

export async function connectElectrum(onNotification, onClose, signal) {
  const socket = new WebSocket(ELECTRUM_URL);
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  let closeError = new Error("SHRINCSnet Electrum connection closed.");

  function close(error = closeError) {
    if (closed) return;
    closed = true;
    closeError = error;
    signal?.removeEventListener("abort", onAbort);
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
    socket.close();
    onClose?.(error);
  }

  const onAbort = () => close(signal.reason);
  socket.addEventListener("close", () => close(), { once: true });
  socket.addEventListener("error", () => close(new Error("Could not reach SHRINCSnet Electrum.")), { once: true });
  socket.addEventListener("message", ({ data }) => {
    try {
      if (typeof data !== "string" || data.length > 8_000_000) throw closeError;
      const decoded = JSON.parse(data);
      for (const message of Array.isArray(decoded) ? decoded : [decoded]) {
        if (typeof message?.method === "string") {
          onNotification?.(message.method, message.params);
          continue;
        }
        const request = pending.get(message?.id);
        if (!request) continue;
        pending.delete(message.id);
        if (message.error || !Object.hasOwn(message, "result")) {
          request.reject(new Error("SHRINCSnet Electrum rejected a request."));
        } else request.resolve(message.result);
      }
    } catch (error) {
      close(error);
    }
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("SHRINCSnet Electrum connection timed out."));
      close();
    }, 3500);
    const opened = () => {
      clearTimeout(timer);
      resolve();
    };
    const failed = () => {
      clearTimeout(timer);
      reject(closeError);
    };
    socket.addEventListener("open", opened, { once: true });
    socket.addEventListener("close", failed, { once: true });
    socket.addEventListener("error", failed, { once: true });
    if (signal?.aborted) {
      failed();
      onAbort();
    } else signal?.addEventListener("abort", onAbort, { once: true });
  });

  async function batch(calls) {
    if (!calls.length) return [];
    if (closed) throw closeError;
    const packets = calls.map(([method, params]) => ({ jsonrpc: "2.0", id: ++nextId, method, params }));
    const results = Promise.all(packets.map(({ id }) =>
      new Promise((resolve, reject) => pending.set(id, { resolve, reject }))));
    const timer = setTimeout(() => close(new Error("SHRINCSnet Electrum request timed out.")), 8000);
    try {
      socket.send(JSON.stringify(packets));
      return await results;
    } catch (error) {
      close(error);
      await results.catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  return { batch, close };
}
