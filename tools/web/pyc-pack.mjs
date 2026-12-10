// pyc-pack.mjs: Python bytecode made ahead of time, so that a Python in the browser
// (Pyodide) does not compile every module it imports at every start (~1.9 s per
// Python start; Pyodide runs with sys.dont_write_bytecode, and the stdlib is a zip,
// so nothing is ever cached). Bytecode is made by the same Pyodide (node), as
// checked-hash .pyc (PEP 552): Python uses a .pyc only if the hash of the source
// beside it matches, else it compiles the source as before. Output unchanged.
//
//   node pyc-pack.mjs stdlib <web/vendor/pyodide>
//     python_stdlib.zip gets a .pyc beside each .py (in place; again: no change)
//   node pyc-pack.mjs tree <web/vendor/pyodide> <out.pyc.pack> [--packages a,b] [--wheel W.whl]...
//                          [--zip Z.zip=/extract/dir]... [--import mod,mod]
//     the bytecode of the .py files a driver's Python has (the Pyodide packages
//     and wheels it loads, its zips unpacked where it unpacks them): all of them,
//     or with --import only the modules those imports load (--import-zips: and
//     every module of the driver's own zips, with what they import). Paths as
//     the tree sys.pycache_prefix=/pyc reads (<dir of the .py>/<name>.cpython-314.pyc), in a pack (uint32 LE index length, JSON [[path, size], ...], the bytes)
//     that pyenv.js mounts read-only, read on demand (WORKERFS).
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const [mode, dir, ...rest] = process.argv.slice(2);
const V = resolve(dir) + "/";
const { loadPyodide } = await import(V + "pyodide.mjs");
const py = await loadPyodide({ indexURL: V });

if (mode === "stdlib") {
  py.FS.writeFile("/tmp/in.zip", readFileSync(V + "python_stdlib.zip"));
  const n = py.runPython(String.raw`
import zipfile, importlib.util
from importlib._bootstrap_external import _code_to_hash_pyc
src = zipfile.ZipFile('/tmp/in.zip')
names = set(src.namelist())
added = 0
with zipfile.ZipFile('/tmp/out.zip', 'w', zipfile.ZIP_DEFLATED) as out:
    for info in src.infolist():
        data = src.read(info)
        out.writestr(info, data)
        if not info.filename.endswith('.py') or info.filename + 'c' in names:
            continue
        try:  # (the file name zipimport gives the source when it compiles it)
            # (as zipimport compiles it: line endings made \n, this file name)
            code = compile(data.replace(b'\r\n', b'\n').replace(b'\r', b'\n'),
                           '/lib/python314.zip/' + info.filename, 'exec', dont_inherit=True)
        except SyntaxError:
            continue  # (test data: compiled, and failing, as before)
        pyc = zipfile.ZipInfo(info.filename + 'c', info.date_time)
        pyc.compress_type = zipfile.ZIP_DEFLATED
        out.writestr(pyc, _code_to_hash_pyc(code, importlib.util.source_hash(data), True))
        added += 1
added
`);
  if (n) writeFileSync(V + "python_stdlib.zip", py.FS.readFile("/tmp/out.zip"));
  console.log(`python_stdlib.zip: ${n} .pyc added`);
} else if (mode === "tree") {
  const out = resolve(rest.shift());
  const packages = [], dirs = ["/lib/python3.14/site-packages"], imports = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--packages") packages.push(...rest[++i].split(",").filter(Boolean));
    else if (rest[i] === "--wheel") packages.push(resolve(rest[++i]));
    else if (rest[i] === "--import") imports.push(...rest[++i].split(",").filter(Boolean));
    else if (rest[i] === "--import-zips") imports.push("*");
    else if (rest[i] === "--zip") {
      const [zip, to] = rest[++i].split("=");
      py.unpackArchive(new Uint8Array(readFileSync(zip)), "zip", { extractDir: to });
      dirs.push(to);
    }
  }
  if (packages.length) await py.loadPackage(packages, { messageCallback: () => {}, errorCallback: (e) => console.error("pyc-pack: " + e) });
  py.globals.set("dirs", py.toPy(dirs));
  py.globals.set("imports", py.toPy(imports));
  // [[path in the /pyc tree, size], ...] and the bytes, in that order
  const index = py.runPython(String.raw`
import os, sys, importlib, importlib.util, json
from importlib._bootstrap_external import _code_to_hash_pyc
sys.pycache_prefix = '/pyc'
sources = []
if imports:  # only the modules these imports load (with the driver's folders on the path)
    # (as the drivers set it up: their zips' folders, a zip's site/ folder of
    # vendored packages, and a psutil stand-in as Bakta's driver makes)
    sys.path[:0] = [p for d in dirs[1:] for p in (d, d + '/site') if os.path.isdir(p)] + \
        [os.path.dirname(d) for d in dirs[1:]]
    import types
    sys.modules.setdefault('psutil', types.ModuleType('psutil')).cpu_count = lambda logical=True: 1
    if '*' in imports:  # --import-zips: every module of the driver's own zips
        imports.remove('*')
        for top in dirs[1:]:
            for root, subdirs, files in os.walk(top):
                subdirs[:] = [x for x in subdirs if x not in ('tests', 'test')]
                rel = os.path.relpath(root, top)
                if rel == 'site' or rel.startswith('site' + os.sep):  # (importable from site/)
                    rel = os.path.relpath(root, top + '/site')
                rel = rel.replace(os.sep, '.')
                for f in sorted(files):
                    if not f.endswith('.py') or f == 'setup.py':
                        continue
                    name = f[:-3] if rel == '.' else rel + ('' if f == '__init__.py' else '.' + f[:-3])
                    if f == '__init__.py' and rel == '.':
                        continue
                    imports.append(name)
    for name in imports:
        try:
            importlib.import_module(name)
        except Exception as e:  # (what it did import is still packed)
            print(f'pyc-pack: import {name}: {e!r}', file=sys.stderr)
    for m in list(sys.modules.values()):
        f = getattr(m, '__file__', None)
        if f and f.endswith('.py') and any(f.startswith(d + '/') for d in dirs):
            sources.append(f)
else:  # every .py in these folders
    for top in dirs:
        for root, _, files in os.walk(top):
            sources += [os.path.join(root, f) for f in files if f.endswith('.py')]
index = []
with open('/tmp/out.bin', 'wb') as out:
    for path in sorted(set(sources)):
        data = open(path, 'rb').read()
        try:
            code = compile(data, path, 'exec', dont_inherit=True)  # (as the import system does)
        except SyntaxError:
            continue
        pyc = _code_to_hash_pyc(code, importlib.util.source_hash(data), True)
        out.write(pyc)
        index.append([importlib.util.cache_from_source(path)[len('/pyc/'):], len(pyc)])
json.dumps(index)
`);
  // pack: uint32 LE length of the JSON index, the index, then the files' bytes
  const head = Buffer.from(index);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(head.length);
  writeFileSync(out, Buffer.concat([len, head, Buffer.from(py.FS.readFile("/tmp/out.bin"))]));
  console.log(`${out}: ${JSON.parse(index).length} .pyc`);
} else {
  console.error("usage: pyc-pack.mjs stdlib <pyodide dir> | tree <pyodide dir> <out.pyc.pack> [--packages a,b] [--wheel W.whl]... [--zip Z.zip=/dir]... [--import mod,mod]");
  process.exit(2);
}
