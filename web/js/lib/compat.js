// Browser capability checks for running the WebAssembly tools.

// Smallest module that declares a 64-bit memory: (memory i64 1)
const MEMORY64_PROBE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x05, 0x03, 0x01, 0x04, 0x01]);
// (func (result v128) i32.const 0 i8x16.splat)
const SIMD_PROBE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, 0x03, 0x02, 0x01, 0x00,
  0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b]);

function validate(bytes) {
  try { return WebAssembly.validate(bytes); } catch { return false; }
}

/** Major version of a Chromium-based browser (Chrome, Edge, ...), or null. */
function chromiumVersion() {
  const brands = navigator.userAgentData?.brands || [];
  const b = brands.find((x) => x.brand === "Chromium");
  if (b) return Number(b.version);
  const m = /Chrom(?:e|ium)\/(\d+)/.exec(navigator.userAgent);
  return m ? Number(m[1]) : null;
}

// The tools' runtime refuses older Chromium ("requires Chrome v133"), and JSPI
// ships in 137. Feature probes alone are not enough: an outdated Chrome can
// validate a 64-bit module (behind a flag or partially) and still fail at run time.
const MIN_CHROMIUM = 137;

export function checkCapabilities() {
  const hasWasm = typeof WebAssembly === "object";
  const chromium = chromiumVersion();
  return [
    {
      key: "version",
      label: chromium ? `Chrome/Edge ${chromium}` : "Browser",
      ok: chromium !== null && chromium >= MIN_CHROMIUM,
      help: chromium !== null
        ? `This browser is version ${chromium}; version ${MIN_CHROMIUM} or newer is needed. ` +
          "Update it (in Chrome: Settings > About Chrome), then reload this page."
        : `Use Chrome or Edge ${MIN_CHROMIUM}+ (Firefox and Safari are not supported yet).`,
    },
    {
      key: "isolation",
      label: "Multithreading",
      ok: self.crossOriginIsolated === true && typeof SharedArrayBuffer === "function",
      help: "The page must be served with cross-origin isolation headers (COOP/COEP).",
    },
    {
      key: "memory64",
      label: "64-bit WebAssembly",
      ok: hasWasm && validate(MEMORY64_PROBE),
      help: "Needs Chrome or Edge 133+, or Firefox 134+.",
    },
    {
      key: "simd",
      label: "SIMD",
      ok: hasWasm && validate(SIMD_PROBE),
      help: "Needs a browser with WebAssembly SIMD (all current browsers).",
    },
    {
      key: "jspi",
      label: "Python bridge (JSPI)",
      ok: hasWasm && typeof WebAssembly.Suspending === "function",
      help: "Needs Chrome or Edge 137+ (WebAssembly JavaScript Promise Integration).",
    },
  ];
}
