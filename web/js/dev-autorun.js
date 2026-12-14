// Local development only. ?wf=spades&autorun=<url>[,<url>]&type=--nano-hq&mode=--isolate&threads=8 :
// load reads from URLs and run, then store timings in localStorage("autorun-result")
// (and with &report=1 post them to the development server).
// For timing in a tab that no automation debugger is attached to (an attached
// debugger slows WebAssembly ~4x).
const $ = (sel, root = document) => root.querySelector(sel);
export function autorun({ go, toolStep, toolById }) {
  const q = new URLSearchParams(location.search);
  if (!q.get("wf") || !toolById(q.get("wf"))) return;
  go(`#/tool/${q.get("wf")}`);
  if (q.get("autorun")) {
    (async () => {
      const step = toolStep(q.get("wf"));
      const root = step.root;
      const files = [];
      for (const url of q.get("autorun").split(",")) {
        files.push(new File([await fetch(url).then((r) => r.blob())], url.split("/").pop()));
      }
      await step.setFiles(files);
      if (q.get("type")) $("#read-type", root).value = q.get("type");
      if (q.has("mode")) $("#mode", root).value = q.get("mode"); // empty: standard SPAdes
      if (q.get("threads")) $("#threads", root).value = q.get("threads");
      // &set=genome-size:4.6m,asm-coverage:40 fills any other control by id
      for (const pair of (q.get("set") || "").split(",").filter(Boolean)) {
        const el = $("#" + pair.split(":")[0], root);
        el.value = pair.split(":")[1];
        el.dispatchEvent(new Event("input"));
      }
      // &installdb=1: install a missing database from the mirror first (dev timing runs)
      await new Promise((r) => setTimeout(r, 1000));
      const dl = $("#data-download", root);
      if (q.get("installdb") && dl && !dl.hidden && $("#run", root).disabled) dl.click();
      // wait until the form is ready (database check or install)
      for (let i = 0; i < 3000 && $("#run", root).disabled; i++) await new Promise((r) => setTimeout(r, 200));
      const t0 = Date.now();
      globalThis.bioTimings = [];
      globalThis.bioLog = [];
      globalThis.bioMarks = [];
      // &report=1: how far the run is, every 5 s (see the end of this function)
      const progress = !q.get("report") ? 0 : setInterval(() => fetch("/__result?progress", { method: "POST",
        body: JSON.stringify({ seconds: Math.round((Date.now() - t0) / 1000), heading: $("#progress h3", root)?.textContent,
          log: $("#log", root)?.textContent.slice(-1500), visible: document.visibilityState }) }).catch(() => {}), 5000);
      await step.submit();
      const tEnd = Date.now();
      const lines = $("#log", root).textContent.split("\n")
        .filter((l) => />>>STAGE|Parallel stage|Computing consensus|Separating|Correcting|^=====/.test(l));
      const info = $("#results table", root)?.innerText || "";
      // checksum of each .tsv/.tab result without # lines, to compare with native
      const digests = {};
      for (const a of root.querySelectorAll("a[download]")) {
        if (!/\.(tsv|tab)$/.test(a.download)) continue;
        const rows = (await (await fetch(a.href)).text()).split("\n").filter((l) => l && !l.startsWith("#"));
        const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rows.join("\n")));
        digests[a.download] = { rows: rows.length, sha256: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("") };
      }
      // every download byte for byte (to compare two engine paths: &disk=1 against off)
      const outFiles = {};
      for (const a of root.querySelectorAll("a[download]")) {
        try {
          const buf = await (await fetch(a.href)).arrayBuffer();
          const hash = await crypto.subtle.digest("SHA-256", buf);
          outFiles[a.download] = { bytes: buf.byteLength, sha256: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("") };
        } catch (e) { outFiles[a.download] = { error: String(e) }; }
      }
      const result = JSON.stringify({
        seconds: Math.round((Date.now() - t0) / 1000), heading: $("#progress h3", root).textContent,
        // when the run was started and ended, in seconds since 1970 (the tools' timing
        // lines use the same clock: their first tool's start minus this is the start-up)
        startedAt: t0 / 1000, endedAt: tEnd / 1000, marks: globalThis.bioMarks || [],
        stages: lines, contigs: info, tools: globalThis.bioTimings || [], digests, files: outFiles,
        log: (globalThis.bioLog || []).filter((l) => !/^\d+ \$ /.test(l)).slice(0, 400),
        browser: navigator.userAgent, isolated: globalThis.crossOriginIsolated === true,
      });
      try { localStorage.setItem("autorun-result", result); } catch { /* storage unavailable */ }
      // &report=1: also to the development server (tools/web/serve.mjs), for
      // browsers no tool can read the page of (Firefox, Safari)
      clearInterval(progress);
      if (q.get("report")) fetch("/__result", { method: "POST", body: result }).catch(() => {});
    })();
  }
}
