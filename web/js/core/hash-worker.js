// SHA-256 of a file, off the main thread. Files that fit in memory go to the browser's
// own implementation; larger ones (reads) are read in pieces and hashed here.
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);

export function hasher() {
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const W = new Uint32Array(64);
  const buf = new Uint8Array(64);
  let n = 0, len = 0;
  function block(p, o) {
    for (let i = 0; i < 16; i++, o += 4) W[i] = (p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3];
    for (let i = 16; i < 64; i++) {
      const a = W[i - 15], b = W[i - 2];
      W[i] = (W[i - 16] + ((a >>> 7 | a << 25) ^ (a >>> 18 | a << 14) ^ (a >>> 3)) + W[i - 7] + ((b >>> 17 | b << 15) ^ (b >>> 19 | b << 13) ^ (b >>> 10))) | 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (h + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
      const t2 = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  return {
    update(p) {
      len += p.length;
      let o = 0;
      if (n) {
        while (n < 64 && o < p.length) buf[n++] = p[o++];
        if (n < 64) return;
        block(buf, 0); n = 0;
      }
      for (; o + 64 <= p.length; o += 64) block(p, o);
      while (o < p.length) buf[n++] = p[o++];
    },
    digest() {
      const hi = Math.floor(len / 0x20000000), lo = (len * 8) % 0x100000000;
      buf[n++] = 0x80;
      if (n > 56) { buf.fill(0, n); block(buf, 0); n = 0; }
      buf.fill(0, n, 56);
      new DataView(buf.buffer).setUint32(56, hi); new DataView(buf.buffer).setUint32(60, lo);
      block(buf, 0);
      return [...H].map((x) => x.toString(16).padStart(8, "0")).join("");
    },
  };
}

const NATIVE_MAX = 256 << 20;
async function sha256(file) {
  if (file.size <= NATIVE_MAX && globalThis.crypto?.subtle) {
    const d = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
    return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
  }
  const h = hasher();
  const STEP = 16 << 20;
  for (let o = 0; o < file.size; o += STEP) h.update(new Uint8Array(await file.slice(o, o + STEP).arrayBuffer()));
  return h.digest();
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  let chain = Promise.resolve();
  self.onmessage = ({ data: { id, file } }) => {
    chain = chain.then(() => sha256(file)).then((hex) => self.postMessage({ id, hex }), (err) => self.postMessage({ id, error: String(err?.message || err) }));
  };
}
