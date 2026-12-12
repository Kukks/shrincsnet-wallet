let worker;
let derivationAsset;
let sequence = 0;
const pending = new Map();

export function derivationWorkerCount() {
    const { hardwareConcurrency = 0, deviceMemory } = globalThis.navigator ?? {};
    if (typeof Worker !== "function" || hardwareConcurrency < 4 || deviceMemory < 4)
        return 0;
    return Math.min(deviceMemory >= 8 ? 3 : 1, Math.floor(hardwareConcurrency / 2) - 1);
}

export function getDerivationAsset() {
    return derivationAsset;
}

function failWorker(activeWorker) {
    if (worker !== activeWorker)
        return;

    activeWorker.terminate();
    worker = undefined;
    derivationAsset = undefined;
    for (const { reject } of pending.values())
        reject(new Error("The wallet engine stopped. Unlock the wallet to start again."));
    pending.clear();
}

function startWorker() {
    const activeWorker = new Worker(new URL("./wallet-worker.js", import.meta.url), { type: "module" });
    activeWorker.addEventListener("error", event => {
        event.preventDefault();
        failWorker(activeWorker);
    });
    activeWorker.addEventListener("messageerror", () => failWorker(activeWorker));
    activeWorker.addEventListener("message", ({ data }) => {
        if (worker !== activeWorker)
            return;
        if (data.derivationAsset) {
            derivationAsset = data.derivationAsset;
            return;
        }

        const request = pending.get(data.id);
        if (!request)
            return;
        pending.delete(data.id);

        if (data.result?.ok === true)
            request.resolve(data.result);
        else
            request.reject(new Error(data.result?.error ?? "The wallet operation failed."));
    });
    return activeWorker;
}

export async function invoke(request) {
    const shareAsset = !worker && derivationWorkerCount() > 0;
    const activeWorker = worker ??= startWorker();
    const id = ++sequence;
    return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
            activeWorker.postMessage({ id, request, shareAsset });
        } catch {
            pending.delete(id);
            reject(new Error("Could not send request to the wallet engine."));
        }
    });
}
