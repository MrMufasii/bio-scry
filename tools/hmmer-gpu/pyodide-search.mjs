// pyhmmer in Pyodide (the web app's Bakta path: WebAssembly, one thread), timed.
//   node pyodide-search.mjs <hmmdb> <seqs.fa> <out.tbl> [survivors.bin]
import { loadPyodide } from '/Users/alex/Bioinformatics Universal Porting/node_modules/pyodide/pyodide.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const wheels = path.join(os.homedir(), '.cache/bioinfo-universal/pyodide-wheels');
const [db, fa, out, surv] = process.argv.slice(2);
const py = await loadPyodide();
await py.loadPackage(path.join(wheels, 'pyhmmer-0.12.3-cp312-abi3-pyemscripten_2026_0_wasm32.whl'));
// the data under ~/.cache/bioinfo-universal and this folder, at the same paths
for (const d of [path.join(os.homedir(), '.cache/bioinfo-universal'), here]) {
  try {
    py.FS.mkdirTree(d);
    py.FS.mount(py.FS.filesystems.NODEFS, { root: d }, d);
  } catch (e) { console.error('mount', d, e.errno); process.exit(1); }
}
py.globals.set('argv', ['pyhmmer_search.py', db, fa, '1', out, ...(surv ? [surv] : [])]);
await py.runPythonAsync(`
import sys, types
psutil = types.ModuleType('psutil')   # as web/js/engine/bakta-worker.js: Pyodide has no psutil
psutil.cpu_count = lambda logical=True: 1
sys.modules['psutil'] = psutil
sys.argv = list(argv)
sys.path.insert(0, ${JSON.stringify(here)})
import pyhmmer_search
pyhmmer_search.main()
`);
