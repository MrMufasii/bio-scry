// Typing: MLST with mlst 2.35.0 (PubMLST schemes, database of 2025-12-29). mlst is
// Perl and runs in the WebAssembly Perl; the blastn it starts is the WebAssembly
// BLAST+. The scheme is found automatically for each genome.
import { run as runTool, MAX_HOSTS } from "../engine/tools.js";

const $ = (sel, root) => root.querySelector(sel);
const FASTA_RE = /\.(fasta|fna|fa|fas|fsa|ffn|gbk|gb|gbff|embl)(\.gz)?$/i;
const MLST = { url: "vendor/typing/mlst.zip", mount: "/opt/mlst" };
const decoder = new TextDecoder();

function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const tools = {
  perl: {
    base: "vendor/perl/perl", spawn: true,
    preload: [{ url: "vendor/perl/perl-lib.zip", mount: "/opt/perl/lib/5.40.2" },
      { url: "vendor/typing/perl-extra.zip", mount: "/opt/perl-extra" }, MLST,
      { url: "vendor/snippy/snippy.zip", mount: "/opt/snippy" }],
  },
  mlst: { runner: "perl", path: "/opt/mlst/bin/mlst" },
  any2fasta: { runner: "perl", path: "/opt/snippy/binaries/noarch/any2fasta" },
  // the same package (loaded once) gives blastn the database
  blastn: { base: "vendor/blast/blastn", preload: [MLST] },
};

let lastRows = null;
let lastTies = {}; // genome path -> ["klebsiella ST11", ...] (schemes that scored the same)

export const typing = {
  id: "typing",
  name: "MLST typing",
  sub: "mlst · PubMLST",
  template: "tpl-typing",
  busyLabel: "Typing…",
  againLabel: "Type again",
  addHint: "Add one or more genome assemblies",
  tools,
  example: null,
  stages: [
    { id: "type", label: "find alleles (BLAST)" },
    { id: "summary", label: "sequence types" },
  ],
  stageFromLine(line) {
    if (/^>>> stage (\S+)/.test(line)) return /^>>> stage (\S+)/.exec(line)[1];
    return null;
  },
  outputs: [
    { name: "mlst.tsv", label: "MLST results (TSV)", primary: true },
    { name: "mlst.log", label: "Full log" },
  ],

  buildEnv() {
    return {
      PERL5LIB: "/opt/perl-extra/lib", TMPDIR: "/tmp", HOME: "/work",
      // mlst checks that blastn and any2fasta are on PATH (placeholders there; the
      // shell runs the registered tools)
      PATH: "/opt/mlst/stubs:/usr/local/bin:/usr/bin:/bin",
      PERL_JSON_BACKEND: "JSON::PP",
    };
  },

  async runOnPage({ files, inputPaths, values, onLine, env }) {
    const genomes = inputPaths.filter((p) => FASTA_RE.test(p)).sort();
    if (!genomes.length) throw new Error("Add genome assemblies as FASTA (or GenBank) files.");
    const log = [];
    const say = (line) => { log.push(line); onLine(line); };
    say(">>> stage type");
    // Genomes are typed independently: one mlst per genome, several at once in
    // their own tool hosts (opts.parallel), the threads shared between them. The
    // rows are those of one mlst run over all genomes, in the same order.
    const width = Math.min(genomes.length, MAX_HOSTS);
    const threads = Math.max(1, Math.ceil(values.threads / width));
    const runs = new Array(genomes.length);
    let next = 0;
    await Promise.all(Array.from({ length: width }, async () => {
      while (next < genomes.length) {
        const k = next++;
        const lines = [];
        const sayG = (line) => { lines.push(line); onLine(line); };
        const args = ["--threads", String(threads)];
        if (values.scheme) args.push("--scheme", values.scheme);
        args.push(genomes[k]);
        sayG("$ mlst " + args.join(" "));
        const res = await runTool("mlst", args, null, { files: [], dirs: ["/work"] }, files, sayG, env,
          { cwd: "/work", parallel: true });
        runs[k] = { res, lines };
      }
    }));
    for (const { lines } of runs) log.push(...lines);
    const res = {
      code: runs.find((r) => r.res.code !== 0)?.res.code || 0,
      stdout: concatBytes(runs.map((r) => r.res.stdout)),
    };
    say(">>> stage summary");
    const tsv = decoder.decode(res.stdout);
    // mlst warns when another scheme scores the same as the one it reports:
    // "WARNING: ecoli_achtman_4(14464)==klebsiella(11) score=100 /input/x.fna"
    lastTies = {};
    for (const line of log) {
      const m = /WARNING: \S+\(\S+\)==(\S+)\((\S+)\) score=\S+ (.+)$/.exec(line);
      if (m) (lastTies[m[3]] ||= []).push(`${m[1]} ST${m[2]}`);
    }
    lastRows = tsv.split("\n").filter(Boolean).map((l) => l.split("\t"));
    const outputs = {
      "mlst.tsv": new Blob([lastRows.map((r) => [r[0].replace(/^\/input\//, ""), ...r.slice(1)].join("\t")).join("\n") + "\n"]),
      "mlst.log": new Blob([log.join("\n") + "\n"]),
    };
    return { code: res.code, outputs };
  },

  /** The last run's results, to show them again later (restore). */
  snapshot() { return { lastRows, lastTies }; },
  restore(s) { ({ lastRows, lastTies } = s); },

  async renderResults(root, outputs, ok) {
    const verdict = $("#verdict", root);
    const table = $("#mlst-table", root);
    if (!ok || !lastRows || !lastRows.length) {
      verdict.textContent = "Typing did not finish. Check the log for details.";
      verdict.className = "verdict partial";
      table.replaceChildren();
      return;
    }
    const typed = lastRows.filter((r) => r[2] && r[2] !== "-").length;
    verdict.className = typed === lastRows.length ? "verdict" : "verdict partial";
    verdict.textContent = `${typed} of ${lastRows.length} genome${lastRows.length === 1 ? "" : "s"} assigned a sequence type.`;
    const tied = lastRows.filter((r) => lastTies[r[0]]).length;
    if (tied) {
      verdict.textContent += ` ${tied} matched more than one scheme equally well: check the species (see the note in the table).`;
      verdict.className = "verdict partial";
    }
    const maxAlleles = Math.max(...lastRows.map((r) => r.length - 3));
    table.innerHTML = `<thead><tr><th>Genome</th><th>Scheme</th><th class="num">ST</th>` +
      `<th colspan="${maxAlleles}">Alleles</th></tr></thead>`;
    const tb = table.createTBody();
    for (const r of lastRows) {
      const tr = tb.insertRow();
      tr.insertCell().textContent = r[0].split("/").pop();
      const sc = tr.insertCell();
      sc.textContent = r[1] === "-" ? "no scheme matched" : r[1];
      if (lastTies[r[0]]) {
        const note = document.createElement("small");
        note.className = "tie";
        note.textContent = "equally good: " + lastTies[r[0]].join(", ");
        sc.append(document.createElement("br"), note);
      }
      const st = tr.insertCell();
      st.className = "num st";
      st.textContent = r[2];
      for (const a of r.slice(3)) {
        const td = tr.insertCell();
        td.textContent = a;
        // exact (n), novel (~n), partial (n?), missing (-), multiple (n,m)
        td.className = "allele" + (/^[A-Za-z_]+\(\d+\)$/.test(a) ? "" : " inexact");
      }
    }
  },
};
