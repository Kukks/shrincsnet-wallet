let worker;
let sequence = 0;
const pending = new Map();

function failWorker(activeWorker) {
    if (worker !== activeWorker)
        return;

    activeWorker.terminate();
    worker = undefined;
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
    const activeWorker = worker ??= startWorker();
    const id = ++sequence;
    return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
            activeWorker.postMessage({ id, request });
        } catch {
            pending.delete(id);
            reject(new Error("Could not send request to the wallet engine."));
        }
    });
}
