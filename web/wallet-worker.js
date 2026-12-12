import { dotnet } from "./_framework/dotnet.js";

let startup;
const deriveOnly = new URL(self.location.href).searchParams.get("derive") === "1";
let restoring = false;
let restored = false;

async function fetchNativeAsset(url, integrity) {
    const response = await fetch(url, { cache: "no-cache", integrity });
    if (response.ok) {
        void (async () => {
            const bytes = await response.clone().blob();
            self.postMessage({ derivationAsset: { url, integrity, bytes } });
        })().catch(() => {});
    }
    return response;
}

async function start({ shareAsset, asset }) {
    const builder = dotnet.withDiagnosticTracing(false);
    if (deriveOnly) builder.withConfig({ disableNoCacheFetch: true });
    if (deriveOnly || shareAsset) {
        builder.withResourceLoader((type, _, url, integrity) => {
            if (type !== "dotnetwasm") return;
            if (!deriveOnly) {
                if (integrity && new URL(url, self.location.href).origin === self.location.origin)
                    return fetchNativeAsset(url, integrity);
                return;
            }
            if (asset?.url === url && asset.integrity === integrity && asset.bytes instanceof Blob)
                return Promise.resolve(new Response(asset.bytes, { headers: { "content-type": "application/wasm" } }));
            return Promise.reject(new Error("The cached wallet runtime did not match this build."));
        });
    }
    const runtime = await builder.create();
    const exports = await runtime.getAssemblyExports(runtime.getConfig().mainAssemblyName);
    await runtime.runMain(runtime.getConfig().mainAssemblyName, []);
    return exports.Wallet.Wasm.EntryPoint;
}

self.addEventListener("message", async ({ data: { id, request, shareAsset, asset } }) => {
    if (deriveOnly) {
        if (request?.op === "restore" && request.profile === "v2" && !restoring) {
            restoring = true;
        } else if (request?.op !== "addresses" || !restored) {
            self.postMessage({ id, result: { ok: false, error: "The derivation engine only opens Canopy v2 and derives addresses." } });
            return;
        }
    }
    let entry;
    try {
        entry = await (startup ??= start({ shareAsset, asset }));
    } catch {
        self.postMessage({ id, result: { ok: false, error: "Could not load the WebAssembly wallet engine. Reload the page to retry." } });
        return;
    }

    try {
        let result = JSON.parse(entry.Invoke(JSON.stringify(request)));
        if (deriveOnly && request.op === "restore") restored = result.ok === true && result.profile === "v2";
        if (deriveOnly && request.op === "addresses" && result.ok) result = { ok: true, cache: result.cache };
        self.postMessage({ id, result });
    } catch {
        self.postMessage({ id, result: { ok: false, error: "The wallet engine could not complete this operation." } });
    }
});
