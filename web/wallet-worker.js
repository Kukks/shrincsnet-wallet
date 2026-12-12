import { dotnet } from "./_framework/dotnet.js";

let startup;

async function start() {
    const runtime = await dotnet.withDiagnosticTracing(false).create();
    const exports = await runtime.getAssemblyExports(runtime.getConfig().mainAssemblyName);
    await runtime.runMain(runtime.getConfig().mainAssemblyName, []);
    return exports.Wallet.Wasm.EntryPoint;
}

self.addEventListener("message", async ({ data: { id, request } }) => {
    let entry;
    try {
        entry = await (startup ??= start());
    } catch {
        self.postMessage({ id, result: { ok: false, error: "Could not load the WebAssembly wallet engine. Reload the page to retry." } });
        return;
    }

    try {
        const result = JSON.parse(entry.Invoke(JSON.stringify(request)));
        self.postMessage({ id, result });
    } catch {
        self.postMessage({ id, result: { ok: false, error: "The wallet engine could not complete this operation." } });
    }
});
