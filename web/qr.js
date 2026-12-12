import qrcode from "./vendor/qrcode.mjs";

const svgNamespace = "http://www.w3.org/2000/svg";

export function qrSvg(address) {
    if (typeof address !== "string" || !/^tb1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{8,87}$/.test(address))
        throw new Error("Expected a SHRINCSnet SegWit address.");

    const code = qrcode(0, "M");
    code.addData(address, "Byte");
    code.make();

    const size = code.getModuleCount();
    const svg = document.createElementNS(svgNamespace, "svg");
    svg.setAttribute("viewBox", `-4 -4 ${size + 8} ${size + 8}`);
    svg.setAttribute("shape-rendering", "crispEdges");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Receive address QR code");

    const background = document.createElementNS(svgNamespace, "rect");
    background.setAttribute("x", "-4");
    background.setAttribute("y", "-4");
    background.setAttribute("width", size + 8);
    background.setAttribute("height", size + 8);
    background.setAttribute("fill", "#fff");

    const modules = document.createElementNS(svgNamespace, "path");
    const squares = [];
    for (let row = 0; row < size; row++)
        for (let column = 0; column < size; column++)
            if (code.isDark(row, column))
                squares.push(`M${column} ${row}h1v1h-1z`);
    modules.setAttribute("d", squares.join(""));
    modules.setAttribute("fill", "#000");
    svg.append(background, modules);
    return svg;
}
