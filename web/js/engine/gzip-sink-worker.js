// Reads a pipe (pipe.js) to its end and gzips what comes through, as `| gzip >
// file` does: a tool's output goes into the compressed file as it is written,
// and is never in memory whole (see gzip-sink.js). Replies with the Blob.
// Message in: { pipe: SharedArrayBuffer }. Out: { blob } | { error }.
import { PipeReader } from "./pipe.js";

self.onmessage = async (e) => {
  try {
    const reader = new PipeReader(e.data.pipe);
    const gz = new CompressionStream("gzip");
    const done = new Response(gz.readable).blob(); // (the browser keeps a large Blob on disk)
    const writer = gz.writable.getWriter();
    const buf = new Uint8Array(1 << 20);
    // (for timing runs: how long it waited for the tool, and for the compressor)
    const stats = { bytes: 0, writes: 0, waitTool: 0, waitGzip: 0, start: performance.timeOrigin + performance.now() };
    for (let n, t = performance.now(); (n = reader.read(buf)) > 0; t = performance.now()) {
      const t1 = performance.now();
      stats.waitTool += t1 - t;
      stats.bytes += n;
      stats.writes++;
      await writer.ready; // (the compressor sets the pace: nothing queues up)
      await writer.write(buf.slice(0, n));
      stats.waitGzip += performance.now() - t1;
    }
    const t2 = performance.now();
    await writer.close();
    const blob = await done;
    stats.waitGzip += performance.now() - t2;
    stats.end = performance.timeOrigin + performance.now();
    self.postMessage({ blob, stats });
  } catch (err) {
    self.postMessage({ error: String(err && err.stack || err) });
  }
};
