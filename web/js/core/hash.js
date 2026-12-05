// SHA-256 checksums of the files a sample was given, worked out in the background
// (core/hash-worker.js) so a report can say exactly which files its results came from.
let worker = null, seq = 0;
const waiting = new Map();
const made = new WeakMap(); // File -> Promise<hex>

/** The file's SHA-256 as hex (one computation per File object). Rejects where workers are unavailable. */
export function sha256(file) {
  if (made.has(file)) return made.get(file);
  const p = new Promise((resolve, reject) => {
    try {
      if (!worker) {
        worker = new Worker(new URL("./hash-worker.js", import.meta.url), { type: "module" });
        worker.onmessage = ({ data }) => {
          const w = waiting.get(data.id);
          waiting.delete(data.id);
          if (w) data.hex ? w.resolve(data.hex) : w.reject(new Error(data.error));
        };
        worker.onerror = () => { for (const w of waiting.values()) w.reject(new Error("checksum worker failed")); waiting.clear(); worker = null; };
      }
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, file });
    } catch (err) { reject(err); }
  });
  made.set(file, p);
  p.catch(() => made.delete(file));
  return p;
}
