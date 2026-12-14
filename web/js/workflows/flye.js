// Long-read assembly with Flye.
import { parseAssemblyInfo } from "../lib/assembly.js";

const DEEP = 100;     // reads this many times the genome: suggest a coverage limit
const forms = new WeakMap(); // form root -> its coverage-limit state
const SUGGESTED = 40; // the limit Flye's manual suggests for the first assembly

/** "5m", "500k", "4600000" as a number of bases (0 if it isn't one). */
function genomeBases(text) {
  const m = /^(\d+(?:\.\d+)?)([kmg]?)$/i.exec(String(text).trim());
  return m ? Number(m[1]) * { "": 1, k: 1e3, m: 1e6, g: 1e9 }[m[2].toLowerCase()] : 0;
}

/** Bases per byte of a reads file, roughly: FASTQ is half qualities, gzip about halves FASTQ and quarters FASTA. */
function basesPerByte(name) {
  const gz = /\.gz$/i.test(name), fasta = /\.(fa|fasta|fna)(\.gz)?$/i.test(name);
  return fasta ? (gz ? 3.5 : 1) : (gz ? 1 : 0.5);
}

export const flye = {
  id: "flye",
  name: "Long-read assembly",
  sub: "Flye",
  template: "tpl-flye",
  worker: "js/engine/flye-worker.js",
  // WebAssembly tools the driver calls (run on the page's main thread)
  tools: {
    "flye-modules": "vendor/flye/flye-modules",
    "flye-minimap2": "vendor/flye/flye-minimap2",
    "flye-samtools": "vendor/flye/flye-samtools",
  },
  // Python driver package, and how helper workers prepare for parallel stages
  python: {
    packages: [{ url: "vendor/flye/flye-py.zip", extractDir: "/opt/flye" }],
    helperSetup: `
sys.path[:0] = ["/opt/flye"]
biobridge.register_tools("flye-modules", "flye-minimap2", "flye-samtools")
import flye.utils.utils as _u
_u.which = lambda program: program
import flye_fast
flye_fast.install()
`,
  },
  example: {
    url: "vendor/examples/ecoli_500kb_reads.fastq.gz",
    name: "ecoli_500kb_reads.fastq.gz",
    settings: { "read-type": "--pacbio-raw", "genome-size": "500k" },
  },
  stages: [
    { id: "configure", label: "configure" },
    { id: "assembly", label: "assemble" },
    { id: "consensus", label: "consensus" },
    { id: "repeat", label: "repeat graph" },
    { id: "contigger", label: "contigs" },
    { id: "polishing", label: "polish" },
    { id: "finalize", label: "finalize" },
  ],
  outputs: [
    { name: "assembly.fasta", label: "Assembly (FASTA)", primary: true },
    { name: "assembly_graph.gfa", label: "Assembly graph (GFA)" },
    { name: "assembly_info.txt", label: "Contig table" },
    { name: "flye.log", label: "Full log" },
  ],
  browse: [{ name: "assembly.fasta" }, { name: "assembly_graph.gfa" }],

  /** Contig records for the results screen. */
  async contigs(outputs) {
    return outputs["assembly_info.txt"] ? parseAssemblyInfo(await outputs["assembly_info.txt"].text()) : null;
  },

  /** Environment for the WebAssembly tools (values: form controls by id). */
  buildEnv(values) {
    return values["low-memory"] ? { FLYE_HASH_KMER_COUNTER: "1" } : {};
  },

  /** Flye command-line arguments (without -o) from form values and mounted inputs. */
  buildArgs(values, inputPaths) {
    const args = [values["read-type"], ...inputPaths, "-t", String(values.threads)];
    if (values["genome-size"]) args.push("-g", values["genome-size"]);
    if (values.meta) args.push("--meta");
    if (values.iterations !== "") args.push("-i", String(values.iterations));
    // (the form refuses a coverage limit without a genome size or with --meta, as Flye does)
    // the 40x cap is on unless unticked; unticked, the user's own limit (or none) applies
    const limit = values["cap-coverage"] ? SUGGESTED : values["asm-coverage"];
    if (limit && values["genome-size"] && !values.meta) args.push("--asm-coverage", String(limit));
    return args;
  },

  /** The coverage limit: what it needs, and a suggestion when the reads are far deeper than Flye needs. */
  setup(root) {
    const cov = root.querySelector("#asm-coverage");
    if (!cov) return;
    const size = root.querySelector("#genome-size"), meta = root.querySelector("#meta");
    const note = root.querySelector("#asm-coverage-note");
    const usual = note.textContent;
    const cap = root.querySelector("#cap-coverage"), capNote = root.querySelector("#cap-note");
    const state = { bases: 0, check: null }; // per form: the workflow also runs as a pipeline step
    forms.set(root, state);
    const check = () => {
      const capped = !!cap?.checked;
      cov.disabled = capped; // the cap decides while it is ticked
      if (capNote) {
        const off = capped && (meta.checked || !genomeBases(size.value));
        capNote.classList.toggle("warn", off);
        capNote.textContent = !capped ? "No cap. Set your own coverage limit under Advanced, or leave it empty to use every read."
          : meta.checked ? "Not applied in metagenome mode: every read is used."
          : !genomeBases(size.value) ? `Enter a genome size (e.g. 5m) for the cap to apply. Without one, every read is used.`
          : `The first assembly uses the longest reads up to ${SUGGESTED}x of the genome, which is much faster and lighter. All reads are still used for the steps after it. Untick to set your own coverage.`;
      }
      cov.setCustomValidity(!cov.value ? "" : meta.checked ? "A coverage limit can't be used with metagenome mode."
        : !genomeBases(size.value) ? "A coverage limit needs a genome size (e.g. 5m)." : "");
      if (cov.validationMessage) cov.closest("details").open = true; // (a browser can't point at a control in a closed section)
      const depth = genomeBases(size.value) ? state.bases / genomeBases(size.value) : 0;
      note.textContent = usual;
      if (!capped && !genomeBases(size.value) && state.bases > DEEP * 5e6 && !cov.value && !meta.checked) {
        // no genome size to judge by: past 100x of a 5 Mb genome, say what the limit needs
        note.textContent = `These reads hold roughly ${(state.bases / 1e9).toFixed(1)} Gb, far more than a bacterial genome needs. `
          + `Enter the genome size above (e.g. 5m) and a coverage limit of ${SUGGESTED} here to make the first assembly much faster; all reads are still used for the steps after it.`;
        cov.closest("details").open = true;
      }
      if (!capped && depth > DEEP && !cov.value && !meta.checked) {
        note.textContent = `These reads are roughly ${Math.round(depth / 10) * 10}x this genome, far more than the first assembly needs. `;
        const use = document.createElement("button");
        use.type = "button"; use.className = "link"; use.textContent = `Use a coverage limit of ${SUGGESTED}`;
        use.onclick = () => { cov.value = SUGGESTED; check(); };
        note.append(use, " to make it much faster and lighter; all reads are still used for the steps after it.");
        cov.closest("details").open = true;
      }
    };
    state.check = check;
    cap?.addEventListener("change", () => { if (!cap.checked) { cov.closest("details").open = true; cov.focus(); } });
    for (const el of [cov, size, meta, cap].filter(Boolean)) { el.addEventListener("input", check); el.addEventListener("change", check); }
    check();
  },

  /** Estimates how many bases the chosen reads hold, for the coverage suggestion. */
  onFiles(files, root) {
    const state = forms.get(root);
    if (!state) return;
    state.bases = files.reduce((n, f) => n + f.size * basesPerByte(f.name), 0);
    state.check();
  },
};
