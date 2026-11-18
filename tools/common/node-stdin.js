// Node validation builds: byte-exact stdin. Emscripten's default Node stdin
// decodes input as UTF-8 text, which corrupts binary streams (BAM through a pipe).
Module["stdin"] = (() => {
  const fs = require("fs");
  const buf = Buffer.alloc(1 << 16);
  let pos = 0, len = 0, eof = false;
  return () => {
    if (pos >= len) {
      if (eof) return null;
      for (;;) {
        try { len = fs.readSync(0, buf, 0, buf.length, null); break; }
        catch (e) { if (e.code !== "EAGAIN") { if (e.code === "EOF") { len = 0; break; } throw e; } }
      }
      pos = 0;
      if (len === 0) { eof = true; return null; }
    }
    return buf[pos++];
  };
})();

// ...and not seekable, as with a real pipe (or the browser's stdin device):
// htslib probes a BAM stream's end with lseek when that succeeds, which here
// silently consumed the first bytes of piped input.
(Module["preRun"] ||= []).push(() => {
  const llseek = FS.llseek;
  FS.llseek = (stream, offset, whence) => {
    if (stream.fd === 0) throw new FS.ErrnoError(70); // ESPIPE
    return llseek(stream, offset, whence);
  };
});
