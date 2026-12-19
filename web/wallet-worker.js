import { dotnet } from "./_framework/dotnet.js";

let startup;
const deriveOnly = new URL(self.location.href).searchParams.get("derive") === "1";
let restoring = false;
let restored;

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

self.addEventListener("message", async ({ data: { id, request, shareAsset, asset, walletId, profile } }) => {
    if (deriveOnly) {
        if (request?.op === "restore" && !restoring && request.profile === profile &&
            (profile === "v2" || profile === "v3" || profile === "v4") && typeof walletId === "string" && /^[a-f0-9]{32}$/.test(walletId)) {
            restoring = true;
        } else if (request?.op !== "addresses" || !restored || restored.id !== walletId || restored.profile !== profile) {
            self.postMessage({ id, result: { ok: false, error: "The derivation engine only restores Canopy v2, v3, or v4 and derives addresses for that wallet." } });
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
        if (deriveOnly && request.op === "restore" && result.ok === true) {
            if (result.id === walletId && result.profile === profile) {
                restored = { id: walletId, profile };
            } else {
                result = { ok: false, error: "The derivation engine opened a different wallet." };
            }
        }
        if (deriveOnly && request.op === "addresses" && result.ok) result = { ok: true, cache: result.cache };
        self.postMessage({ id, result });
    } catch {
        self.postMessage({ id, result: { ok: false, error: "The wallet engine could not complete this operation." } });
    }
});
