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
// Firefox has 64-bit memory since 134 and JSPI since 153; Safari has JSPI since 27.0
// and 64-bit memory since 27.3.
const MIN = { chromium: 137, firefox: 153, safari: 27.3 };

/** Which browser this is, with its version: { kind: chromium | firefox | safari | other, name, version }. */
export function browser() {
  const ua = navigator.userAgent;
  const chromium = chromiumVersion();
  if (chromium !== null) return { kind: "chromium", name: /Edg\//.test(ua) ? "Edge" : "Chrome", version: chromium };
  let m = /Firefox\/(\d+)/.exec(ua);
  if (m) return { kind: "firefox", name: "Firefox", version: Number(m[1]) };
  m = /Version\/(\d+(?:\.\d+)?).*Safari\//.exec(ua);
  if (m) return { kind: "safari", name: "Safari", version: Number(m[1]) };
  return { kind: "other", name: "This browser", version: null };
}

const UPDATE = {
  chromium: "Update it (Settings > About), then reload this page.",
  firefox: "Update it (Firefox > About Firefox), then reload this page.",
  safari: "Safari is updated with macOS (System Settings > General > Software Update). Chrome, Edge and Firefox work today.",
  // every browser on an iPhone or iPad is Safari underneath, so another one there does not help
  ios: "Safari is updated with iOS (Settings > General > Software Update); other browsers on an iPhone or iPad use the same engine. Chrome, Edge and Firefox on a computer work today.",
};
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

export function checkCapabilities() {
  const hasWasm = typeof WebAssembly === "object";
  const b = browser();
  const min = MIN[b.kind];
  return [
    {
      key: "version",
      label: b.version !== null ? `${b.name} ${b.version}` : "Browser",
      // An unknown browser is judged by what it can do (the checks below). So is Safari:
      // its version number says less than the probe (previews report an older one).
      ok: min == null || b.version >= min || (b.kind === "safari" && hasWasm && validate(MEMORY64_PROBE)),
      help: min != null ? `This is ${b.name} ${b.version}; version ${min} or newer is needed. ${UPDATE[IOS && b.kind === "safari" ? "ios" : b.kind]}` : "",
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
      help: "Needs Chrome or Edge 133+, Firefox 134+ or Safari 27.3+.",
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
      help: "Needs Chrome or Edge 137+, Firefox 153+ or Safari 27+ (WebAssembly JavaScript Promise Integration).",
    },
  ];
}
