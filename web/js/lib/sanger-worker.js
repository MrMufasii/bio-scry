// Sanger assembly off the page: a few hundred reads take a second or two to lay out,
// and the window should not stop while they do. lib/sanger.js does the work.
import { assemble, assembleToReference, packContig } from "./sanger.js";

self.onmessage = ({ data }) => {
  const { id, reads, order, ref, opts } = data;
  try {
    const r = ref ? assembleToReference(ref, reads, order, opts) : assemble(reads, order, opts);
    self.postMessage({ id, contigs: r.contigs.map(packContig), unplaced: r.unplaced });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
