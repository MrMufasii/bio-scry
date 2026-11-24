// Read-set statistics: parsed from the readstats tool (tools/qc/readstats.c), and a
// quick look at the first reads to tell short reads from long ones.

/** Statistics from readstats' output. */
export function parseReadstats(text) {
  const lines = text.trim().split("\n");
  const h = lines.shift().split(" ");
  const v = (k) => Number(h[h.indexOf(k) + 1]);
  const hist = lines.map((l) => l.split("\t").map(Number)); // [length, count], ascending
  const reads = v("reads"), bases = v("bases");
  let acc = 0, n50 = 0;
  for (let i = hist.length - 1; i >= 0; i--) {
    acc += hist[i][0] * hist[i][1];
    if (acc * 2 >= bases) { n50 = hist[i][0]; break; }
  }
  return {
    reads, bases, n50, hist,
    mean: reads ? bases / reads : 0,
    longest: hist.length ? hist[hist.length - 1][0] : 0,
    gc: bases ? v("gc") / bases : 0,
    meanQ: v("qn") ? v("qsum") / v("qn") : 0,
  };
}

/** Short (Illumina-like) or long reads, from the mean length of the first reads. */
export async function guessReadType(blob) {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  let stream = blob.slice(0, 4 << 20).stream();
  if (head[0] === 0x1f && head[1] === 0x8b) stream = stream.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  let field = 0, cur = 0, n = 0, bases = 0;
  try {
    outer: for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const c of value) {
        if (c !== 10) { if (field === 1) cur++; continue; }
        if (field === 1) { n++; bases += cur; cur = 0; if (n >= 2000) break outer; }
        field = (field + 1) & 3;
      }
    }
    reader.cancel().catch(() => {});
  } catch {
    // a truncated slice, or the end of one gzip member (bgzip): what was read is enough
  }
  return n && bases / n > 400 ? "long" : "short";
}
