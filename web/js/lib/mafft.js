// Multiple sequence alignment of DNA or protein with MAFFT 7.526, on the page.
//
// MAFFT's front end (`mafft`) is a 3,000-line shell script that starts programs
// from its libexec directory (disttbfast, tbfast, dvtditr, pairlocalalign, ...).
// The page's shell (engine/shell.js) has no `if`, `while`, functions or awk, so
// the script is not run: this module starts the same WebAssembly programs with
// the arguments the script would, for the options below. tools/mafft/test-node.sh
// checks that against the script itself: for every case the programs started and
// their arguments are the same, line by line, and so is the alignment.
//
// What is covered (the script's variable names are kept in plan(), to make it
// easy to read next to core/mafft.tmpl):
//   --auto, --retree 1|2, --maxiterate n, --6merpair, --localpair, --globalpair,
//   --genafpair, --op, --ep, --nuc, --amino, --thread, --threadtb, --threadit,
//   --adjustdirection, --adjustdirectionaccurately, --add, --addfragments,
//   --addfull, --addlong, --keeplength
// Not covered (their programs are not built): PartTree (which --auto takes from
// 200,000 sequences on), --large, RNA structure, seeds, --merge, --anysymbol,
// Clustal/PHYLIP output, --reorder.

export const MAFFT_VERSION = "7.526";

/** The programs of vendor/mafft (tools/mafft/build.sh). */
export const MAFFT_PROGRAMS = ["countlen", "f2cl", "makedirectionlist", "setdirection", "disttbfast",
  "tbfast", "dvtditr", "dndpre", "pairlocalalign", "addsingle"];

// strategy -> the `mafft` options that select it
const STRATEGIES = {
  auto: ["--auto"],
  fftns1: ["--retree", "1"],
  fftns2: ["--retree", "2"],
  fftnsi: ["--retree", "2", "--maxiterate", "2"],
  linsi: ["--localpair", "--maxiterate", "1000"],
  ginsi: ["--globalpair", "--maxiterate", "1000"],
  einsi: ["--genafpair", "--maxiterate", "1000"],
};
const ADD_MODES = { add: "--add", fragments: "--addfragments", full: "--addfull", long: "--addlong" };

const enc = new TextEncoder();
const dec = new TextDecoder();

function strategyKey(strategy) {
  const key = String(strategy ?? "auto").toLowerCase().replace(/[^a-z0-9]/g, "");
  const alias = { default: "fftns2", retree1: "fftns1", retree2: "fftns2", localpair: "linsi", globalpair: "ginsi", genafpair: "einsi" };
  const k = alias[key] || key;
  if (!STRATEGIES[k]) throw new Error(`Unknown MAFFT strategy "${strategy}" (use auto, FFT-NS-1, FFT-NS-2, FFT-NS-i, L-INS-i, G-INS-i or E-INS-i).`);
  return k;
}

/** `add` as given to mafft(): FASTA text, or { fasta, mode } -> { fasta, mode } | null. */
function addOption(add) {
  if (add == null || add === "") return null;
  const a = typeof add === "string" ? { fasta: add, mode: "add" } : { mode: "add", ...add };
  const mode = String(a.mode).toLowerCase().replace(/^-*add(?=.)/, "");
  if (!ADD_MODES[mode]) throw new Error(`Unknown MAFFT add mode "${a.mode}" (use add, fragments, full or long).`);
  if (typeof a.fasta !== "string") throw new Error("add: give the sequences to add as FASTA text, or as { fasta, mode }.");
  return { fasta: a.fasta, mode };
}

/**
 * The `mafft` command line that mafft() reproduces for these options (without the
 * input file; "<add>" stands for the file of sequences to add).
 * @returns {string[]}
 */
export function mafftCommandLine({ strategy = "auto", adjustDirection = false, add = null, keepLength = false,
  threads = 2, reproducible = true, op = null, ep = null, seqType = "auto" } = {}) {
  const args = [...STRATEGIES[strategyKey(strategy)]];
  if (adjustDirection) args.push(adjustDirection === "accurately" ? "--adjustdirectionaccurately" : "--adjustdirection");
  if (op != null) args.push("--op", String(op));
  if (ep != null) args.push("--ep", String(ep));
  if (seqType === "dna" || seqType === "nuc") args.push("--nuc");
  else if (seqType === "protein" || seqType === "amino") args.push("--amino");
  else if (seqType !== "auto" && seqType != null) throw new Error(`Unknown sequence type "${seqType}" (use auto, dna or protein).`);
  const n = Math.max(0, Math.min(64, Math.floor(Number(threads)) || 0));
  args.push("--thread", String(n));
  // Iterative refinement on several threads gives a slightly different alignment
  // from run to run (also natively); on one thread it is always the same.
  if (reproducible && n > 0) args.push("--threadit", "0");
  const a = addOption(add);
  if (a) args.push(ADD_MODES[a.mode], "<add>");
  if (keepLength) args.push("--keeplength");
  return args;
}

/** A number as awk prints it (OFMT "%.6g"; integers as integers). */
function awkNumber(x) {
  if (Number.isInteger(x)) return String(x); // (-0 prints as 0 after an addition, as here)
  let s = x.toPrecision(6);
  if (s.includes("e")) {
    let [m, e] = s.split("e");
    if (m.includes(".")) m = m.replace(/0+$/, "").replace(/\.$/, "");
    return m + "e" + (e[0] === "-" ? "-" : "+") + e.slice(1).padStart(2, "0");
  }
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s;
}

/** The script's `expr "$1" : "[0-9]"` test, then the value as it would pass it on. */
function numberArg(value, name, { negative = false } = {}) {
  const s = String(value).trim();
  if (!(negative ? /^-?[0-9]/ : /^[0-9]/).test(s) || !Number.isFinite(Number(s))) {
    throw new Error(`MAFFT: ${name} must be a number (got "${value}").`);
  }
  return s;
}

function countHeaders(text) { // grep -c '^[>|=]'
  let n = 0;
  for (const line of text.split("\n")) if (/^[>|=]/.test(line)) n++;
  return n;
}

function shellWords(s) {
  return s.split(/\s+/).filter(Boolean);
}

/**
 * Run MAFFT as its script does, with programs started through `exec`.
 *
 * @param {(program: string, args: string[], stdin: Uint8Array|null) =>
 *   Promise<{code: number, stdout: Uint8Array, stderr: string}>} exec runs one of
 *   MAFFT_PROGRAMS in the working directory
 * @param {{read(name: string): Uint8Array, write(name: string, data: Uint8Array): void,
 *   exists(name: string): boolean, rename(from: string, to: string): void}} dir the
 *   working directory (the script's temporary directory)
 * @param {string} fastaText sequences to align (with `add`: the existing alignment)
 * @param {object} options as for mafft(); plus threadsTree, threadsRefine
 *   (--threadtb, --threadit)
 * @param {(line: string) => void} [say] the script's own messages
 * @returns {Promise<{fasta: string, strategy: string, map: string|null}>}
 */
export async function runMafft(exec, dir, fastaText, options = {}, say = () => {}) {
  const cli = mafftCommandLine(options);
  const addOpt = addOption(options.add);
  const has = (flag) => cli.includes(flag);
  const valueOf = (flag) => (cli.includes(flag) ? cli[cli.indexOf(flag) + 1] : null);
  const fail = (message) => { throw new Error("MAFFT: " + message); };
  const text = (name) => dec.decode(dir.read(name));
  const put = (name, s) => dir.write(name, typeof s === "string" ? enc.encode(s) : s);
  const concat = (...names) => {
    const parts = names.map((n) => dir.read(n));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  };
  /** `prog args < stdinFile > stdoutFile`; `|| exit 1` unless unchecked. */
  const run = async (prog, argText, stdinFile, stdoutFile, { unchecked = false } = {}) => {
    const res = await exec(prog, shellWords(argText), stdinFile ? dir.read(stdinFile) : null);
    if (stdoutFile) dir.write(stdoutFile, res.stdout);
    if (res.code !== 0 && !unchecked) {
      // the program's own last words first (rules of "=" and progress counters are not that)
      const lines = res.stderr.split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !/^[=\-]+$/.test(l));
      const last = lines[lines.length - 1];
      fail(`${last ? last + " " : ""}(${prog} stopped with code ${res.code})` +
        (lines.length > 1 ? "\n" + lines.slice(-6, -1).join("\n") : ""));
    }
    return res;
  };

  // --- options, as the script's variables after its option loop ------------------------
  let auto = has("--auto") ? 1 : 0;
  let distance = "ktuples";
  let pairspecified = 0;
  if (has("--localpair")) { distance = "local"; pairspecified = 1; }
  if (has("--globalpair")) { distance = "global"; pairspecified = 1; }
  if (has("--genafpair")) { distance = "localgenaf"; pairspecified = 1; }
  let cycle = valueOf("--retree") != null ? Number(valueOf("--retree")) : 2;
  let iterate = valueOf("--maxiterate") != null ? Number(valueOf("--maxiterate")) : 0;
  const gop = valueOf("--op") != null ? numberArg(valueOf("--op"), "op") : "1.53";
  const gopdist = gop;
  let aof = valueOf("--ep") != null ? awkNumber(-1.0 * Number(numberArg(valueOf("--ep"), "ep", { negative: true }))) : "0.000";
  const seqtype = has("--nuc") ? "-D" : has("--amino") ? "-P" : "";
  const adjustdirection = has("--adjustdirectionaccurately") ? 2 : has("--adjustdirection") ? 1 : 0;
  const numthreads = Number(valueOf("--thread"));
  const threadArg = (v, name) => {
    const n = Math.floor(Number(v));
    if (!Number.isFinite(n) || n < 0) fail(`${name} must be 0 or more.`);
    return n;
  };
  let numthreadstb = options.threadsTree != null ? threadArg(options.threadsTree, "threadsTree") : -1;
  let numthreadsit = options.threadsRefine != null ? threadArg(options.threadsRefine, "threadsRefine")
    : valueOf("--threadit") != null ? Number(valueOf("--threadit")) : -1;
  if (numthreadstb < 0) numthreadstb = numthreads < 16 ? numthreads : 16;
  if (numthreadsit < 0) numthreadsit = numthreads < 8 ? numthreads : 8;
  const fragment = !addOpt ? 0 : { add: 0, fragments: 1, full: -1, long: -2 }[addOpt.mode];
  const addarg0 = addOpt ? "-K -I" : " ";
  let add2ndhalfarg = has("--keeplength") ? "  -Y " : " ";

  let weighti = "2.7";
  let laof = "0.100";
  let lexp = "-0.100";
  let pgaof = "0.10";
  const lgop = "-2.00", pggop = "-2.00", pgexp = "-0.10", LGOP = "-6.00", LEXP = "-0.000";
  const tuplesize = 6, unalignlevel = "0.0", spfactor = "100.0", minimumweight = "0.00001";
  const termgapopt = " -O ", algopt = "  ", algoptit = "  ", treealg = " -X 0.1 ", memopt = " ", weightopt = " ";
  const legacygapopt = " ", mergearg = " ", outnum = " ", scoreoutarg = " ", focusarg = " ", scorecalcopt = " ";
  const anchoropt = "", terminalmargin = 100, gexp = 0, npickup = 0, fixthreshold = "0.0", randomseed = 0;
  const parallelizationstrategy = "BAATARI2", distformat = "hat2", namelength = -1, linelength = 60;
  const fft = 1;
  let usenaivepairscore = " ";
  let treeext = "none";
  let treeinopt = "  ";
  let bunkatsuopt = " ";

  // --- input files ----------------------------------------------------------------------
  if (typeof fastaText !== "string" || !/^[>|=]/m.test(fastaText)) {
    fail("the input has no sequences (FASTA text is expected).");
  }
  // cat "$1" | tr "\r" "\n" > infile; echo "" >> infile
  put("infile", fastaText.replace(/\r/g, "\n") + "\n");
  // cat "$addfile" | tr "\r" "\n" | grep -v "^$" > _addfile; cat _addfile >> infile
  const addText = addOpt
    ? addOpt.fasta.replace(/\r/g, "\n").split("\n").filter((l) => l !== "").map((l) => l + "\n").join("") : "";
  put("_addfile", addText);
  put("infile", text("infile") + addText);
  for (const f of ["_aamtx", "_subalignmentstable", "_guidetree", "_codonpos", "_codonscore", "_seedtablefile",
    "_lara.params", "pdblist", "ownlist", "_externalanchors"]) put(f, "");

  let nadd = 0;
  if (addOpt) {
    await run("countlen", "", "_addfile", "addsize", { unchecked: true });
    nadd = Number(text("addsize").trim().split(/\s+/)[0]) || 0;
    if (nadd === 0) fail("the sequences to add are empty or not FASTA.");
  }

  if (auto === 1) {
    await run("countlen", "", "infile", "size", { unchecked: true });
    const size = text("size").trim().split(/\s+/);
    const nseqAuto = Number(size[0]), nlen = Number(size[2]);
    if (!Number.isFinite(nseqAuto) || !Number.isFinite(nlen)) fail("could not read the input (countlen).");
    if (nlen < 3000 && nseqAuto < 100) { distance = "local"; iterate = 1000; cycle = 1; }
    else if (nlen < 1000 && nseqAuto < 200) { distance = "local"; iterate = 2; cycle = 1; }
    else if (nlen < 10000 && nseqAuto < 500) { distance = "ktuples"; iterate = 2; cycle = 2; }
    else if (nseqAuto < 20000) { distance = "ktuples"; iterate = 0; cycle = 2; }
    else if (nseqAuto < 100000) { distance = "ktuples"; iterate = 0; cycle = 2; if (fragment === 0) treeext = "memsavetree"; }
    else if (nseqAuto < 200000) { distance = "ktuples"; iterate = 0; cycle = 1; if (fragment === 0) treeext = "memsavetree"; }
    else fail(`${nseqAuto} sequences: --auto would use PartTree, which this build does not include.`);
    if (fragment !== 0) {
      const norg = nseqAuto - nadd, npair = norg * nadd;
      say("nadd =  " + nadd); say("npair =  " + npair); say("nseq =  " + nseqAuto); say("nlen =  " + nlen);
      if (norg === 0) fail("there is no sequence to add to.");
      if (npair > 10000000 || nlen > 5000 || nadd > 500000) {
        distance = "ktuples";
        say(`use ktuples, size=${tuplesize}!`);
      } else if (npair > 3000000 || nlen > 5000) {
        distance = "multi"; weighti = "0.0";
        say("use multipair, weighti=0.0!");
      } else {
        distance = "multi";
        say(`use multipair, weighti=${weighti}!`);
      }
      pairspecified = 1;
    }
  }

  // aof=`awk "BEGIN{print 0.0 + \"$similarityoffset\" + $aof}"` (similarityoffset 0.0), and so on
  aof = awkNumber(0.0 + Number(aof));
  laof = awkNumber(0.0 + Number(laof));
  pgaof = awkNumber(0.0 + Number(pgaof));
  if (iterate > 16) iterate = 16; // (iteratelimit of the default parallelisation strategy)
  const rnaopt = "  ", rnaoptit = " -F ";
  const model = " -b 62 ";

  const treeoutopt = " ", distoutopt = "";
  if (/^[ \t]+>/m.test(text("infile"))) fail("a sequence name line starts with a space or tab; remove it.");
  const nseq = countHeaders(text("infile"));
  if (nseq === 2) cycle = 1;
  if (cycle > 3) cycle = 3;
  if (nseq > 60000 && iterate > 1) fail("too many sequences for iterative refinement (--maxiterate); use --auto or FFT-NS-2.");
  if (fragment !== 0 && pairspecified === 0) distance = "multi";
  if (fragment !== 0 && !["multi", "local", "ktuples"].includes(distance)) {
    fail("adding fragments works with --auto, FFT-NS-2 (6-mer distances) or L-INS-i (local pairwise alignment) only.");
  }

  let localparam;
  if (distance === "ktuples") {
    localparam = "";
    weighti = "0.0";
  } else {
    localparam = "-l " + weighti;
    if (cycle > 1) cycle = 1;
  }
  if (distance === "localgenaf") {
    aof = "0.000"; laof = "0.0"; lexp = "0.0"; usenaivepairscore = "-Z";
  }
  const paramFft = fft === 1 ? " -F " : " ";

  let memsavetree = 0;
  if (treeext !== "none") { // (only --auto sets it here, with 6-mer distances)
    treeinopt = " -U ";
    put("_guidetree", "very compact\n");
    memsavetree = 1;
    if (iterate > 0) fail("iterative refinement is not supported for this many sequences.");
  }

  let addarg = " ", addsinglearg = " ";
  if (nadd > 0) {
    if (fragment === 1) {
      addarg = `${addarg0} ${nadd} -g -0.01`; addsinglearg = ""; cycle = 1; iterate = 0;
    } else if (fragment === -1) {
      addarg = `${addarg0} ${nadd}`; addsinglearg = "-V"; cycle = 1; iterate = 0;
    } else if (fragment === -2) {
      addarg = `${addarg0} ${nadd}`; addsinglearg = "-V"; add2ndhalfarg += " -p "; cycle = 1;
      usenaivepairscore = "-Z"; laof = "0.0"; lexp = "0.0"; iterate = 0;
    } else {
      addarg = `${addarg0} ${nadd}`; addsinglearg = ""; bunkatsuopt = " -B ";
      if (add2ndhalfarg !== " " && (auto === 1 || iterate > 0)) iterate = 0;
    }
  } else if (add2ndhalfarg !== " ") {
    fail("keepLength is supported only when sequences are added (add).");
  }

  let cycletbfast, cycledisttbfast;
  if (localparam === "" && fragment === 0) {
    cycletbfast = 1; cycledisttbfast = cycle === 0 ? 1 : cycle;
  } else {
    cycletbfast = cycle; cycledisttbfast = 1;
  }

  let strategy = distance === "global" ? "G-" : distance === "local" ? "L-" : distance === "multi" ? "Multi-"
    : distance === "localgenaf" ? "E-" : fft === 1 ? "FFT-" : "NW-";
  if (memsavetree === 1) strategy += "large-";
  if (Number(weighti) > 0) strategy += "I";
  strategy += "NS-";
  if (iterate > 0) strategy += "i";
  else if (fragment === 1) strategy += "fragment";
  else if (fragment === -1) strategy += "full";
  else if (fragment === -2) strategy += "long";
  else strategy += cycle;
  let explanation = "?", performance = "Not tested.";
  if (strategy === "L-INS-i") {
    explanation = `Iterative refinement method (<${iterate}) with LOCAL pairwise alignment information`;
    performance = "Probably most accurate, very slow";
  } else if (strategy === "E-INS-i") {
    explanation = `Iterative refinement method (<${iterate}) with LOCAL pairwise alignment with generalized affine gap costs (Altschul 1998)`;
    performance = "Suitable for sequences with long unalignable regions, very slow";
  } else if (strategy === "G-INS-i") {
    explanation = `Iterative refinement method (<${iterate}) with GLOBAL pairwise alignment information`;
    performance = "Suitable for sequences of similar lengths, very slow";
  } else if (strategy === "L-INS-1") {
    explanation = "Progressive method incorporating LOCAL pairwise alignment information";
  } else if (strategy === "G-INS-1") {
    explanation = "Progressive method incorporating GLOBAL pairwise alignment information";
  } else if (strategy === "FFT-NS-i") {
    explanation = `Iterative refinement method (max. ${iterate} iterations)`;
    performance = iterate > 2 ? "Accurate but slow" : "Standard";
  } else if (strategy === "FFT-NS-2") {
    explanation = `Progressive method (guide trees were built ${cycle} times.)`;
    performance = "Fast but rough";
  } else if (strategy === "FFT-NS-1") {
    explanation = "Progressive method (rough guide tree was used.)";
    performance = "Very fast but very rough";
  }
  const outputopt = `-f -l ${linelength}`;

  // --- the programs -----------------------------------------------------------------------
  put("pre", "");
  if (adjustdirection > 0) {
    const fragarg = "-F";
    await run("makedirectionlist", `${fragarg} -C ${numthreads} -m -I ${nadd} -i infile -t 0.00 ` +
      (adjustdirection === 1 ? "-r 5000 -o a" : "-r 100 -o a -d"), null, "_direction", { unchecked: true });
    await run("setdirection", `${mergearg} -d _direction -i infile`, null, "infiled");
    dir.rename("infiled", "infile");
  }
  put("hat3.seed", "");

  // tbfast's second half, common to the pairwise strategies
  const tbfastTail = (withTermgap) => `-W ${minimumweight} -V -${gopdist} -s ${unalignlevel} ${legacygapopt} ${mergearg} ` +
    `${withTermgap ? termgapopt : ""} ${outnum} ${addarg} ${add2ndhalfarg} -C ${numthreadstb} ${rnaopt} ${weightopt} ${treeinopt} ` +
    `${treeoutopt} ${distoutopt} ${seqtype} ${model} -f -${gop} -Q ${spfactor} -h ${aof}  ${paramFft} ${localparam}   ` +
    `${algopt} ${treealg} ${scoreoutarg} ${focusarg}`;
  const addsingle = (first) => `-Q 100 ${legacygapopt} ${first} -O ${outnum} ${addsinglearg} ${addarg} ${add2ndhalfarg} ` +
    `-C ${numthreads} ${memopt} ${weightopt} ${treeinopt} ${treeoutopt} ${distoutopt} ${seqtype} ${model} -f -${gop}  -h ${aof}  ` +
    `${paramFft} ${localparam}   ${algopt} ${treealg}`;

  if (distance === "global") {
    await run("tbfast", `_  -u ${unalignlevel} ${localparam}  -C ${numthreads} ${seqtype} ${model} -g ${pgexp} -f ${pggop} ` +
      `-Q ${spfactor} -h ${pgaof}  -A  ${usenaivepairscore} ${focusarg}  _ -+ ${iterate} ` + tbfastTail(false), "infile", null);
  } else if (distance === "local") {
    if (fragment !== 0) {
      await run("pairlocalalign", `${localparam} ${addarg}   -C ${numthreads} ${seqtype} ${model}  -g ${lexp} -f ${lgop} ` +
        `-Q ${spfactor} -h ${laof} -L ${usenaivepairscore}`, "infile", null);
      put("hat3", concat("hat3.seed", "hat3"));
      await run("addsingle", addsingle(""), "infile", null);
    } else {
      await run("tbfast", `_  -u ${unalignlevel} ${localparam} -C ${numthreads} ${seqtype} ${model}  -g ${lexp} -f ${lgop} ` +
        `-Q ${spfactor} -h ${laof} -L ${usenaivepairscore} ${focusarg} _ -+ ${iterate} ` + tbfastTail(true), "infile", null);
    }
  } else if (distance === "localgenaf") {
    await run("tbfast", `_ -u ${unalignlevel} ${localparam} -C ${numthreads} ${seqtype} ${model} -g ${lexp} -f ${lgop} ` +
      `-Q ${spfactor} -h ${laof} -O ${LGOP} -E ${LEXP} -N ${usenaivepairscore} ${focusarg} _ -+ ${iterate} ` + tbfastTail(true),
    "infile", null);
  } else if (distance === "multi") { // (only with fragment != 0)
    await run("dndpre", `-y ${distformat} ${model} -M 2 ${addarg} -C ${numthreads} ${seqtype} ${model} -g ${lexp} -f ${lgop} ` +
      `-h ${laof}  ${usenaivepairscore}`, "infile", null);
    dir.rename("hat2", "hat2i");
    await run("pairlocalalign", `${localparam} ${addarg}   -C ${numthreads} ${seqtype} ${model}  -g ${lexp} -f ${lgop} ` +
      `-Q ${spfactor} -h ${laof} -Y ${usenaivepairscore}`, "infile", null);
    put("hatx", concat("hat3.seed", "hat3"));
    dir.rename("hat2", "hat2n");
    dir.rename("hatx", "hat3");
    await run("addsingle", addsingle("-d"), "infile", null);
  } else if (fragment !== 0) { // 6-mer distances
    await run("addsingle", addsingle(`-W ${tuplesize}`), "infile", null);
  } else {
    await run("disttbfast", `-q ${npickup} -E ${cycledisttbfast} -V -${gopdist}  -s ${unalignlevel} ${legacygapopt} ${mergearg} ` +
      `-W ${tuplesize} ${termgapopt} ${outnum} ${addarg} ${add2ndhalfarg} -C ${numthreads}-${numthreadstb} ${memopt} ${weightopt} ` +
      `${treeinopt} ${treeoutopt} ${distoutopt} ${seqtype} ${model} -g ${gexp} -f -${gop} -Q ${spfactor} -h ${aof}  ${paramFft} ` +
      `${algopt} ${treealg} ${scoreoutarg} ${anchoropt} -x ${terminalmargin}`, "infile", "pre");
    dir.rename("hat3.seed", "hat3");
  }

  while (cycletbfast > 1) {
    await run("tbfast", `-W ${minimumweight} -V -${gopdist} -s ${unalignlevel} ${legacygapopt} ${mergearg} ${termgapopt} ${outnum} ` +
      `-C ${numthreadstb} ${rnaopt} ${weightopt} ${treeoutopt} ${distoutopt} ${memopt} ${seqtype} ${model}  -f -${gop} ` +
      `-Q ${spfactor} -h ${aof} ${paramFft}  ${localparam} ${algopt} -J ${treealg} ${scoreoutarg}`, "pre", null);
    cycletbfast--;
  }

  if (iterate > 0) {
    if (distance === "ktuples") {
      await run("dndpre", `-y ${distformat} ${seqtype} ${model} -M 2 -C ${numthreads}`, "pre", null);
    }
    await run("dvtditr", `-W ${minimumweight} ${bunkatsuopt} -E ${fixthreshold} -s ${unalignlevel}  ${legacygapopt} ${mergearg} ` +
      `${outnum} -C ${numthreadsit} -t ${randomseed} ${rnaoptit} ${memopt} ${scorecalcopt} ${localparam} -z 50 ${seqtype} ${model} ` +
      `-f -${gop} -Q ${spfactor} -h ${aof}  -I ${iterate} ${weightopt} ${treeinopt} ${algoptit} ${treealg} ` +
      `-p ${parallelizationstrategy}  ${scoreoutarg}  -K ${nadd}`, "pre", null);
  }

  say("");
  say("Strategy:");
  say(` ${strategy} (${performance})`);
  say(` ${explanation}`);
  say("");

  const out = await run("f2cl", `-n ${namelength} ${outputopt}`, "pre", null);
  const fasta = dec.decode(out.stdout);
  if (!fasta.startsWith(">")) fail("no alignment was written.");
  // with keepLength: the columns removed from the added sequences
  const map = dir.exists("_deletemap") && dir.read("_deletemap").length ? text("_deletemap") : null;
  return { fasta, strategy, map };
}

/** A working directory in memory, for runMafft(). */
export function memoryDir() {
  const files = new Map();
  return {
    files,
    read(name) {
      const data = files.get(name);
      if (!data) throw new Error("MAFFT: a program did not write its output file: " + name);
      return data;
    },
    write(name, data) { files.set(name, data); },
    exists(name) { return files.has(name); },
    rename(from, to) { files.set(to, this.read(from)); files.delete(from); },
  };
}

const WORK = "/work/mafft";
const toolName = (program) => "mafft-" + program;

/**
 * Align sequences with MAFFT 7.526, running in the page's tool host.
 *
 * @param {string} fastaText the sequences (DNA or protein, FASTA). With `add`: the
 *   existing alignment or reference to add to, which is kept as it is.
 * @param {object} [options]
 * @param {string} [options.strategy] "auto" (`--auto`), "fftns2" (FFT-NS-2,
 *   `--retree 2`), "linsi" (L-INS-i, `--localpair --maxiterate 1000`), "ginsi"
 *   (G-INS-i, `--globalpair --maxiterate 1000`); also "fftns1", "fftnsi", "einsi".
 *   Case and punctuation are ignored ("L-INS-i" is "linsi").
 * @param {boolean|"accurately"} [options.adjustDirection] `--adjustdirection`:
 *   reverse-complement sequences where that aligns better (names get a "_R_" prefix)
 * @param {string|{fasta: string, mode?: "add"|"fragments"|"full"|"long"}|null} [options.add]
 *   sequences to add to the alignment in fastaText: FASTA text (`--add`), or
 *   { fasta, mode: "fragments" } for `--addfragments` (reads shorter than the
 *   alignment, e.g. Sanger reads against a reference), "full" (`--addfull`), "long"
 *   (`--addlong`)
 * @param {boolean} [options.keepLength] `--keeplength`: insertions in the added
 *   sequences are removed, so the alignment keeps its columns (with `add` only)
 * @param {number} [options.threads] `--thread`
 * @param {boolean} [options.reproducible] true (the default) adds `--threadit 0`:
 *   iterative refinement on one thread, which gives the same alignment every time
 *   (MAFFT's refinement on several threads does not, natively either)
 * @param {number|string} [options.op] `--op`, gap opening penalty (default 1.53)
 * @param {number|string} [options.ep] `--ep`, offset value (default 0.0)
 * @param {"auto"|"dna"|"protein"} [options.seqType] `--nuc` / `--amino`
 * @param {(line: string) => void} [options.onLine] log lines as they come
 * @returns {Promise<{fasta: string, log: string, strategy: string, map: string|null}>}
 *   fasta: the alignment, in input order; log: commands and MAFFT's messages;
 *   strategy: what ran, as MAFFT names it (e.g. "L-INS-i"); map: with keepLength,
 *   MAFFT's table of removed columns, if any
 * @throws {Error} with MAFFT's message when a step fails
 */
export async function mafft(fastaText, { strategy = "auto", adjustDirection = false, add = null, keepLength = false,
  threads = 2, onLine, ...more } = {}) {
  const options = { strategy, adjustDirection, add, keepLength, threads, ...more };
  const tools = await import("../engine/tools.js");
  const base = new URL("../../vendor/mafft/", import.meta.url).href;
  for (const p of MAFFT_PROGRAMS) if (!tools.isRegistered(toolName(p))) tools.register(toolName(p), base + p);

  const log = [];
  const say = (line) => { log.push(line); if (onLine) onLine(line); };
  const dir = memoryDir();
  const exec = async (program, args, stdin) => {
    say(`$ ${program} ${args.join(" ")}`);
    const bundle = { files: [...dir.files].map(([name, data]) => [`${WORK}/${name}`, data]), dirs: [WORK] };
    const res = await tools.run(toolName(program), args, stdin, bundle, [], say, {}, { cwd: WORK });
    for (const [path, data] of res.changed) if (data) dir.write(path.slice(WORK.length + 1), data);
    return { code: res.code, stdout: res.stdout, stderr: dec.decode(res.stderr) };
  };
  say("$ mafft " + mafftCommandLine(options).join(" ") + " <input>");
  try {
    const res = await runMafft(exec, dir, fastaText, options, say);
    return { fasta: res.fasta, log: log.join("\n") + "\n", strategy: res.strategy, map: res.map };
  } catch (e) {
    if (onLine) onLine(String(e.message || e));
    throw e;
  }
}
