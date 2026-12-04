// zstd decompression as a TransformStream (bytes in, bytes out), for databases
// served as .zst (see datastore.js installFromUrl). The decoder is zstd 1.5.7
// compiled to WebAssembly (tools/zstd/build.sh), loaded on first use.

let modulePromise = null;
function loadModule(url) {
  modulePromise ||= import(url).then((m) => m.default());
  return modulePromise;
}

/**
 * @param {string} [url] the decoder's ES module (default: vendor/zstd/zstd-stream.js)
 * @returns {Promise<TransformStream<Uint8Array, Uint8Array>>}
 */
export async function zstdDecompressionStream(url = new URL("../../vendor/zstd/zstd-stream.js", import.meta.url).href) {
  const M = await loadModule(url);
  const outCap = M._zs_out_size();
  let d = 0, out = 0, pos = 0, inBuf = 0, inCap = 0;
  const release = () => {
    if (d) M._zs_free(d);
    for (const p of [out, pos, inBuf]) if (p) M._free(p);
    d = out = pos = inBuf = 0;
  };
  // pos: two size_t slots (output position, input position)
  const getPos = (i) => new Uint32Array(M.HEAPU8.buffer, pos + 4 * i, 1)[0];
  const setPos = (i, v) => { new Uint32Array(M.HEAPU8.buffer, pos + 4 * i, 1)[0] = v; };
  return new TransformStream({
    start() {
      d = M._zs_create();
      out = M._malloc(outCap);
      pos = M._malloc(8);
      if (!d || !out || !pos) throw new Error("zstd: out of memory");
    },
    transform(chunk, ctl) {
      if (chunk.length > inCap) {
        if (inBuf) M._free(inBuf);
        inCap = chunk.length;
        inBuf = M._malloc(inCap);
      }
      M.HEAPU8.set(chunk, inBuf);
      setPos(1, 0);
      while (getPos(1) < chunk.length) {
        setPos(0, 0);
        const r = M._zs_decompress(d, out, outCap, pos, inBuf, chunk.length, pos + 4);
        if (M._zs_is_error(r)) {
          const msg = M.UTF8ToString(M._zs_error_name(r));
          release();
          throw new Error("zstd: " + msg);
        }
        const n = getPos(0);
        if (n) ctl.enqueue(M.HEAPU8.slice(out, out + n));
      }
      // flush what the decoder still holds for this input
      for (;;) {
        setPos(0, 0);
        const r = M._zs_decompress(d, out, outCap, pos, inBuf, chunk.length, pos + 4);
        if (M._zs_is_error(r)) { release(); throw new Error("zstd: " + M.UTF8ToString(M._zs_error_name(r))); }
        const n = getPos(0);
        if (n) ctl.enqueue(M.HEAPU8.slice(out, out + n));
        if (n < outCap) break;
      }
    },
    flush() { release(); },
  });
}
