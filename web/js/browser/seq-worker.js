// Web Worker for the genome browser's whole-sequence scans (see scan.js): the
// page posts { id, op, args } and gets { id, result } or { id, error } back.
import { createScanner } from "./scan.js";

const scanner = createScanner();
self.onmessage = (e) => {
  const { id, op, args } = e.data;
  try {
    self.postMessage({ id, result: scanner.run(op, args) });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
