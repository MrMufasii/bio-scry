// Process host for Perl under Node (validation builds): runs commands with the
// system shell. The web app provides its own (web/js/engine/shell.js).
globalThis.bioDefaultSpawn = async (cmd, inPath, outPath, cwd, FS) => {
  const cp = require("child_process");
  const fs = require("fs");
  const r = cp.spawnSync("/bin/sh", ["-c", cmd], {
    cwd, input: inPath ? fs.readFileSync(inPath) : undefined,
    stdio: [inPath ? "pipe" : "ignore", "pipe", "pipe"], maxBuffer: 1 << 30,
  });
  const write = (fd, buf) => {
    if (buf && buf.length) FS.write(FS.getStream(fd), buf, 0, buf.length);
  };
  if (outPath) fs.writeFileSync(outPath, r.stdout || ""); else write(1, r.stdout);
  write(2, r.stderr);
  if (r.status === null) return 9; // killed by a signal
  return r.status << 8;
};
