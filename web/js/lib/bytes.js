// Large byte arrays as Blobs.
//
// Firefox refuses a Blob part (an ArrayBuffer or a view of one) over 2 GB:
// "Blob constructor: ... can't be an ArrayBuffer or an ArrayBufferView larger
// than 2 GB". Tool outputs reach that (Filtlong keeping 1.26 Gbp of nanopore
// reads writes 2.5 GB of FASTQ), so they are handed to the Blob as views of at
// most 1 GB each: same bytes, no copy.

const PART = 1 << 30;

/** The bytes as Blob parts of at most 1 GB (views, not copies). */
export function blobParts(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength);
  if (bytes.length <= PART) return [bytes];
  const parts = [];
  for (let i = 0; i < bytes.length; i += PART) parts.push(bytes.subarray(i, i + PART));
  return parts;
}

/** A Blob of the bytes, of any size. */
export function blobOf(bytes, options) {
  return new Blob(blobParts(bytes), options);
}
