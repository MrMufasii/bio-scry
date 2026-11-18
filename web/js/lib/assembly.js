// Parsing and summary statistics for assembler outputs.

/** Parse Flye's assembly_info.txt into contig records. */
export function parseAssemblyInfo(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [name, length, cov, circ, repeat, mult] = line.split("\t");
    rows.push({
      name,
      length: Number(length),
      coverage: Number(cov),
      circular: circ === "Y",
      repeat: repeat === "Y",
      multiplicity: Number(mult),
    });
  }
  return rows.sort((a, b) => b.length - a.length);
}

/** Lengths of sequences in a FASTA file. */
export function fastaLengths(text) {
  const lengths = [];
  let cur = -1;
  for (const line of text.split("\n")) {
    if (line.startsWith(">")) { lengths.push(0); cur++; }
    else if (cur >= 0) lengths[cur] += line.trim().length;
  }
  return lengths;
}

export function nx(lengths, fraction = 0.5) {
  const sorted = [...lengths].sort((a, b) => b - a);
  const total = sorted.reduce((s, x) => s + x, 0);
  let acc = 0;
  for (const len of sorted) {
    acc += len;
    if (acc >= total * fraction) return len;
  }
  return 0;
}

export function summarize(contigs) {
  const lengths = contigs.map((c) => c.length);
  const total = lengths.reduce((s, x) => s + x, 0);
  const weightedCov = contigs.reduce((s, c) => s + c.coverage * c.length, 0);
  return {
    total,
    count: contigs.length,
    n50: nx(lengths, 0.5),
    largest: lengths.length ? Math.max(...lengths) : 0,
    circular: contigs.filter((c) => c.circular).length,
    meanCoverage: total ? weightedCov / total : 0,
  };
}

export function formatBp(n) {
  if (n >= 1e6) return [(n / 1e6).toFixed(n >= 1e7 ? 1 : 2), "Mb"];
  if (n >= 1e3) return [(n / 1e3).toFixed(n >= 1e5 ? 0 : 1), "kb"];
  return [String(n), "bp"];
}

/** Contig records from SPAdes' contigs.fasta (>NODE_1_length_268327_cov_41.2). */
export function parseSpadesContigs(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith(">")) {
      if (rows.length) rows[rows.length - 1].seqLen += line.trim().length;
      continue;
    }
    const id = line.slice(1).trim();
    const m = /^NODE_(\d+)_length_(\d+)_cov_([\d.]+)/.exec(id);
    rows.push({
      name: m ? "NODE_" + m[1] : id.split(/\s/)[0],
      length: m ? Number(m[2]) : 0,
      coverage: m ? Number(m[3]) : 0,
      circular: false,
      repeat: false,
      seqLen: 0,
    });
  }
  for (const r of rows) if (!r.length) r.length = r.seqLen;
  return rows.sort((a, b) => b.length - a.length);
}
