// Local static server for web/ with the headers the app needs.
//
// Cross-origin isolation (COOP + COEP) enables SharedArrayBuffer, which
// multithreaded WebAssembly requires. Any production host must send the same
// headers (Netlify, Cloudflare Pages and Vercel can; GitHub Pages cannot).
//
// Usage: node tools/web/serve.mjs [port]
import { createServer } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// A second argument serves another folder: the built site (tools/web/build-site.sh),
// with what Cloudflare Pages does to it: /privacy answers with privacy.html, and the
// pages its _headers file takes out of cross-origin isolation are served without it.
const ROOT = resolve(process.argv[3] || fileURLToPath(new URL("../../web", import.meta.url)));
const OPEN = new Set(); // paths without the isolation headers
try {
  let path = null;
  for (const line of readFileSync(join(ROOT, "_headers"), "utf8").split("\n")) {
    if (line && !/^\s/.test(line)) path = line.trim();
    else if (/!\s*Cross-Origin-Embedder-Policy/.test(line) && path) OPEN.add(path);
  }
} catch { /* not a built site */ }
const PORT = Number(process.argv[2] || process.env.PORT || 8080);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".py": "text/plain; charset=utf-8",
  ".zip": "application/zip",
  ".gz": "application/octet-stream", // never Content-Encoding: the app wants the gzip bytes
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  // Development runs in a browser that cannot be driven from here (Firefox, Safari):
  // the page posts its result (web/js/dev-autorun.js, &report=1) and it is saved
  // to the file named in RESULT_FILE.
  if (req.method === "POST" && url.pathname === "/__result" && process.env.RESULT_FILE) {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    // (?progress: how far the run is, to its own file, while it runs)
    const file = process.env.RESULT_FILE + (url.searchParams.has("progress") ? ".progress" : "");
    req.on("end", () => { writeFileSync(file, Buffer.concat(parts)); res.writeHead(204).end(); });
    return;
  }
  let path = normalize(join(ROOT, decodeURIComponent(url.pathname)));
  if (!path.startsWith(ROOT)) {
    res.writeHead(403).end();
    return;
  }
  try {
    if (!existsSync(path) && existsSync(path + ".html")) path += ".html"; // (clean addresses, as Pages)
    if (statSync(path).isDirectory()) path = join(path, "index.html");
    const st = statSync(path);
    res.writeHead(200, {
      "Content-Type": TYPES[extname(path)] || "application/octet-stream",
      "Content-Length": st.size,
      ...(OPEN.has(url.pathname) ? {} : {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
      }),
      "Cache-Control": "no-cache",
    });
    createReadStream(path).pipe(res);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
  }
}).listen(PORT, () => {
  console.log(`Serving ${ROOT} at http://localhost:${PORT}`);
});
