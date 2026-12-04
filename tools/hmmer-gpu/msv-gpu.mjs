// HMMER 3.4's MSV filter (p7_MSVFilter) as WebGPU compute shaders.
//
// p7_MSVFilter first tries the SSV filter (ssvfilter.c: single ungapped segment,
// no J state, signed saturating bytes) and returns its score unless SSV says it
// cannot be sure (eslENORESULT: the J state could have been used, an overflow is
// uncertain, or a parameter precondition fails); then it runs the full MSV
// recurrence (msvfilter.c). The GPU does the same, in two kernels:
//
//   ssv  every (profile, sequence) pair. Per cell: v = max(v_diag - s, -128),
//        xE = max(xE, v). Exactly HMMER's signed-byte arithmetic (see below).
//   msv  only the pairs SSV could not decide: unsigned bytes with saturating
//        add/sub, the B state from the J state, the per-row overflow test.
//
// So every pair gets HMMER's own xJ byte (or 255 = overflow, score +inf) and the
// CPU turns it into the same float score with the same expression.
//
// Layout: one workgroup = one subgroup of 32 lanes = one profile and a chunk of
// sequences. A group of G lanes works on one sequence; lane t of the group owns B
// consecutive model positions k = t*B+1 .. t*B+B in registers. The diagonal
// dependency (i-1, k-1) crosses lanes with subgroupShuffleUp. SSV runs 32/G
// sequences at once (short models use small groups); MSV needs a per-row maximum
// (subgroupMax) and always uses all 32 lanes for one sequence.
//
// Works in browsers (navigator.gpu) and in Node (the `webgpu` package, Dawn).

const LANES = 32;
const KP = 29;          // amino acid alphabet with degeneracies (esl_alphabet Kp)
const MSV_B = [4, 8, 12, 16, 24, 32, 48, 64, 96, 128];
// SSV (G lanes per sequence, B cells per lane): the smallest G * (B + c) that covers
// the model, c = per-row overhead of a lane in cell units (measured: about 4)
const SSV_OVERHEAD = Number(globalThis.process?.env?.SSV_OVERHEAD ?? 4);
const SSV_B = [4, 8, 12, 16, 20, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128];
function ssvConfig(M) {
  let best = null;
  for (const G of [4, 8, 16, 32])
    for (const B of SSV_B)
      if (G * B >= M && (!best || G * (B + SSV_OVERHEAD) < best[0] * (best[1] + SSV_OVERHEAD))) best = [G, B];
  return best;
}

const COMMON = /* wgsl */ `
enable subgroups;
diagnostic(off, subgroup_uniformity);

struct Prof {
  msvOff: u32,     // first u32 word of the MSV costs (Kp rows of MpadM bytes)
  msvRow: u32,     // MpadM / 4
  params: u32,     // tbm | tec << 8 | base << 16 | bias << 24
  thr: f32,        // pipeline F1 pass threshold (bits), lowered by a safety margin
  scale: f32,      // scale_b
  outIdx: u32,     // profile index in the output
  ssvOff: u32,     // first u32 word of the SSV increments (Kp rows of MpadS signed bytes)
  ssvRow: u32,     // MpadS / 4
};
struct Seq { off: u32, L: u32, tjb: u32, nullsc: f32, orig: u32, p0: u32, p1: u32, p2: u32 };
struct U { nseq: u32, chunk: u32, profBase: u32, cap: u32, stride: u32, pad0: u32, pad1: u32, pad2: u32 };

@group(0) @binding(0) var<storage, read> profs: array<Prof>;
@group(0) @binding(1) var<storage, read> cost: array<u32>;
@group(0) @binding(2) var<storage, read> res: array<u32>;
@group(0) @binding(3) var<storage, read> seqs: array<Seq>;
@group(0) @binding(4) var<storage, read_write> outb: array<atomic<u32>>;
// [0] survivor count, [1] subgroup size, [2] MSV-needed count, [3] unused,
// then cap survivor pairs (profile, sequence), then cap MSV-needed pairs (table index, sorted sequence)
@group(0) @binding(5) var<storage, read_write> lists: array<atomic<u32>>;
@group(0) @binding(6) var<uniform> u: U;

fn residue(a: u32) -> u32 { return (res[a >> 2u] >> ((a & 3u) * 8u)) & 255u; }

// Store the result byte and, if the pair passes (as the pipeline's F1 test, with a
// margin: extra survivors are harmless, the CPU pipeline decides), record it.
fn finish(p: Prof, sq: Seq, xJ: u32, over: bool) {
  let base = (p.params >> 16u) & 255u;
  let val = select(xJ, 255u, over);
  let at = p.outIdx * u.stride + sq.orig;
  atomicOr(&outb[at >> 2u], val << ((at & 3u) * 8u));
  var ok = over;
  if (!over) {
    let usc = ((f32(xJ) - f32(sq.tjb)) - f32(base)) / p.scale - 3.0;
    ok = (usc - sq.nullsc) / 0.6931471805599453 >= p.thr;
  }
  if (ok) {
    let n = atomicAdd(&lists[0], 1u);
    if (n < u.cap) { atomicStore(&lists[4u + 2u * n], p.outIdx); atomicStore(&lists[5u + 2u * n], sq.orig); }
  }
}
`;

function ssvSource(G, B) {
  const W = B / 4;
  // The profile's increments go to workgroup memory when they fit (16 KB); the
  // workgroup is SUBS subgroups that share the profile and split the sequences.
  const NW = KP * G * B / 4;
  const shared = NW <= 4096;
  const SUBS = shared ? 4 : 1;
  const src = shared ? 'wc' : 'cost';
  let decl = '', init = '', body = '';
  for (let j = 0; j < B; j++) { decl += `var d${j}: i32;\n`; init += `d${j} = -128; `; }
  // cost words of the current row (c*) and, loaded one row ahead, of the next row (n*)
  let cdecl = '', load0 = '', loadn = '', shift = '';
  for (let w = 0; w < W; w++) {
    cdecl += `var c${w}: i32; `;
    load0 += `c${w} = i32(${src}[rb0 + ${w * G}u]); `;
    loadn += `let n${w} = i32(${src}[rb1 + ${w * G}u]); `;
    shift += `c${w} = n${w}; `;
  }
  for (let w = W - 1; w >= 0; w--) {
    for (let b = 3; b >= 0; b--) {
      const j = w * 4 + b;
      const prev = j === 0 ? 'diag' : `d${j - 1}`;
      body += `        d${j} = max(${prev} + extractBits(c${w}, ${8 * b}u, 8u), -128); xE = max(xE, d${j});\n`;
    }
  }
  let reduce = '';
  for (let o = G / 2; o >= 1; o /= 2) reduce += `    xE = max(xE, subgroupShuffleXor(xE, ${o}u));\n`;
  return COMMON + /* wgsl */ `
// SSV, exactly as ssvfilter.c: v = sat8(v_diag - s) with s = signed sbv byte, started
// at -128; xE = unsigned max of the bytes. Here the increment -s is stored
// (max(bias - rbv, -127)) and v is kept in i32 with only the -128 floor. Each step
// adds at most bias, so a cell can only pass the +127 ceiling after a value in
// [-1-bias, -2], which HMMER flags (unsigned xE >= 255 - bias) as a possible
// overflow; when nothing is flagged all bytes are negative and HMMER's unsigned
// maximum is the signed maximum + 256.
${shared ? `var<workgroup> wc: array<u32, ${NW}>;` : ''}
@compute @workgroup_size(${LANES * SUBS})
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(subgroup_invocation_id) lane: u32,
        @builtin(subgroup_size) sgsize: u32, @builtin(local_invocation_index) lid: u32) {
  if (wg.x == 0u && wg.y == 0u && lid == 0u) { atomicMax(&lists[1], sgsize); }
  let p = profs[u.profBase + wg.x];
  let sub = lid / ${LANES}u;
  ${shared ? `for (var t = lid; t < ${NW}u; t += ${LANES * SUBS}u) { wc[t] = cost[p.ssvOff + t]; }
  workgroupBarrier();
  let cbase = 0u;` : 'let cbase = p.ssvOff;'}
  let tbm = p.params & 255u;
  let tec = (p.params >> 8u) & 255u;
  let base = (p.params >> 16u) & 255u;
  let bias = i32(p.params >> 24u);
  let g = lane / ${G}u;
  let gl = lane % ${G}u;
  let s0 = wg.y * u.chunk;
  let s1 = min(s0 + u.chunk, u.nseq);
  ${decl}
  for (var sb = s0 + sub * ${LANES / G}u; sb < s1; sb += ${(LANES / G) * SUBS}u) {
    let si = sb + g;
    let valid = si < s1;
    let sq = seqs[min(si, s1 - 1u)];
    let L = select(0u, sq.L, valid);
    let Lmax = subgroupMax(L);
    ${init}
    var xE: i32 = -128;
    let Lm1 = max(L, 1u) - 1u;
    let rb0 = cbase + residue(sq.off) * p.ssvRow + gl;
    ${cdecl}
    ${load0}
    for (var i = 0u; i < Lmax; i++) {
      var diag = subgroupShuffleUp(d${B - 1}, 1u);
      if (gl == 0u) { diag = -128; }
      let rb1 = cbase + residue(sq.off + min(i + 1u, Lm1)) * p.ssvRow + gl;
      ${loadn}
      if (i < L) {
${body}
      }
      ${shift}
    }
${reduce}
    if (gl == 0u && valid) {
      let tjb = sq.tjb;
      var need = (tjb + tbm + tec + u32(bias)) >= 127u;   // SSV precondition
      var over = false;
      var xJ = 0u;
      if (!need) {
        if (xE >= -1 - bias) {                            // xE >= 255 - bias, unsigned
          over = true;
          need = (i32(base) - i32(tjb) - i32(tbm)) < 128; // overflow not certain for MSV
        } else {
          let xE2 = u32(xE + 256) + base - tjb - tbm - 128u;
          if (xE2 >= 255u - u32(bias)) { over = true; }
          else {
            xJ = xE2 - tec;
            need = xJ > base;                             // the J state could have been used
          }
        }
      }
      if (need) {
        let n = atomicAdd(&lists[2], 1u);
        if (n < u.cap) { atomicStore(&lists[4u + 2u * u.cap + 2u * n], u.profBase + wg.x); atomicStore(&lists[5u + 2u * u.cap + 2u * n], si); }
      } else {
        finish(p, sq, xJ, over);
      }
    }
  }
}`;
}

function msvSource(B, listMode) {
  const W = B / 4;
  let decl = '', init = '', body = '';
  for (let j = 0; j < B; j++) { decl += `var d${j}: u32;\n`; init += `d${j} = 0u; `; }
  for (let w = 0; w < W; w++) {
    body += `      r = cost[rowBase + ${w}u];\n`;
    for (let b = 0; b < 4; b++) {
      const j = w * 4 + b;
      body += `      sv = min(max(diag, xB) + bias, 255u); rc = (r >> ${8 * b}u) & 255u; sv = sv - min(sv, rc);` +
              ` diag = d${j}; d${j} = sv; xE = max(xE, sv);\n`;
    }
  }
  const setup = listMode
    ? `let e = 4u + 2u * u.cap + 2u * (u.profBase + wg.x);
  let p = profs[atomicLoad(&lists[e])];
  let s0 = atomicLoad(&lists[e + 1u]);
  let s1 = s0 + 1u;`
    : `let p = profs[u.profBase + wg.x];
  let s0 = wg.y * u.chunk;
  let s1 = min(s0 + u.chunk, u.nseq);`;
  return COMMON + /* wgsl */ `
@compute @workgroup_size(${LANES})
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(subgroup_invocation_id) lane: u32,
        @builtin(subgroup_size) sgsize: u32) {
  if (wg.x == 0u && wg.y == 0u && lane == 0u) { atomicMax(&lists[1], sgsize); }
  ${setup}
  let tbm = p.params & 255u;
  let tec = (p.params >> 8u) & 255u;
  let base = (p.params >> 16u) & 255u;
  let bias = p.params >> 24u;
  ${decl}
  for (var s = s0; s < s1; s++) {
    let sq = seqs[s];
    let tjbm = (sq.tjb + tbm) & 255u;          // (int8_t) tjb_b + (int8_t) tbm_b, as a byte
    var xJ = 0u;
    var xB = base - min(base, tjbm);
    var over = false;
    ${init}
    for (var i = 0u; i < sq.L; i++) {
      let x = residue(sq.off + i);
      let rowBase = p.msvOff + x * p.msvRow + lane * ${W}u;
      var diag = subgroupShuffleUp(d${B - 1}, 1u);
      if (lane == 0u) { diag = 0u; }
      var xE = 0u; var r: u32; var sv: u32; var rc: u32;
${body}
      xE = subgroupMax(xE);
      if (xE + bias >= 255u) { over = true; break; }  // _mm_adds_epu8(xE, bias) == 255
      xE = xE - min(xE, tec);
      xJ = max(xJ, xE);
      let b0 = max(base, xJ);
      xB = b0 - min(b0, tjbm);
    }
    if (lane == 0u) { finish(p, sq, xJ, over); }
  }
}`;
}

export function parseExport(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 0;
  const u32 = () => { const v = dv.getUint32(o, true); o += 4; return v; };
  const f32 = () => { const v = dv.getFloat32(o, true); o += 4; return v; };
  if (u32() !== 0x3156534d) throw new Error('not an msvharness export');
  const nprof = u32(), nseq = u32(), Kp = u32();
  const seqs = [];
  for (let s = 0; s < nseq; s++) seqs.push({ L: u32(), tjb: u32(), nullsc: f32() });
  let total = 0; for (const s of seqs) { s.off = total; total += s.L; }
  const residues = buf.subarray(o, o + total); o += total;
  const profiles = [];
  for (let p = 0; p < nprof; p++) {
    const M = u32(), tbm = u32(), tec = u32(), base = u32(), bias = u32(), thr = f32(), scale = f32();
    const costs = buf.subarray(o, o + Kp * M); o += Kp * M;
    profiles.push({ M, tbm, tec, base, bias, thr, scale, costs });
  }
  return { Kp, seqs, residues, profiles };
}

export class MsvGpu {
  constructor(device) { this.device = device; this.pipelines = new Map(); }

  static async create(gpu) {
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('no WebGPU adapter');
    if (!adapter.features.has('subgroups')) throw new Error('WebGPU adapter without subgroups');
    const device = await adapter.requestDevice({
      requiredFeatures: ['subgroups'],
      requiredLimits: {
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxBufferSize: adapter.limits.maxBufferSize,
      },
    });
    const m = new MsvGpu(device);
    m.gpu = gpu;          // keep the GPU instance alive (Dawn in Node frees it when collected)
    return m;
  }

  pipeline(key) {
    if (!this.pipelines.has(key)) {
      const [kind, a, b] = key.split(':');
      const code = kind === 'ssv' ? ssvSource(+a, +b) : msvSource(+a, kind === 'msvlist');
      const module = this.device.createShaderModule({ code });
      this.pipelines.set(key, this.device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } }));
    }
    return this.pipelines.get(key);
  }

  buffer(data, usage) {
    const size = Math.max(16, (data.byteLength + 3) & ~3);
    const b = this.device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST, mappedAtCreation: true });
    new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    b.unmap();
    return b;
  }

  // Upload a profile database once; it is then searched against any sequence set.
  loadProfiles(Kp, profiles, margin = 0.05) {
    if (Kp !== KP) throw new Error(`alphabet size ${Kp}, the shaders are built for ${KP}`);
    let words = 0;
    const meta = profiles.map((p, idx) => {
      const Bm = MSV_B.find(b => b * LANES >= p.M);
      const cfg = ssvConfig(p.M);
      if (!Bm || !cfg) throw new Error(`model too long for the GPU kernels (M=${p.M})`);
      const m = { idx, p, Bm, MpadM: Bm * LANES, G: cfg[0], Bs: cfg[1], MpadS: cfg[0] * cfg[1] };
      m.msvOff = words; words += Kp * m.MpadM / 4;
      m.ssvOff = words; words += Kp * m.MpadS / 4;
      return m;
    });
    const cost = new Uint8Array(words * 4);
    for (const m of meta) {
      const { p } = m;
      const bias = p.bias;
      for (let x = 0; x < Kp; x++) {
        const row = p.costs.subarray(x * p.M, (x + 1) * p.M);
        // MSV: unsigned costs, positions past M cost 255 (impossible), as HMMER pads
        let at = m.msvOff * 4 + x * m.MpadM;
        cost.set(row, at);
        cost.fill(255, at + p.M, at + m.MpadM);
        // SSV: increment -s, s = signed sbv byte = min(rbv - bias, 127) (p7_oprofile.c
        // sf_conversion: ((bias + 127) -sat rbv) ^ 127); padding rbv 255 gives -127
        at = m.ssvOff * 4 + x * m.MpadS;
        // lane t's word w (positions t*B + 4w .. +3) is stored at word w*G + t: coalesced loads
        for (let k = 0; k < m.MpadS; k++) {
          const rbv = k < p.M ? row[k] : 255;
          const t = Math.floor(k / m.Bs), w = (k % m.Bs) >> 2;
          cost[at + 4 * (w * m.G + t) + (k & 3)] = Math.max(bias - rbv, -127) & 255;
        }
      }
    }
    const table = (list) => {
      const t = new ArrayBuffer(list.length * 32);
      const tu = new Uint32Array(t), tf = new Float32Array(t);
      list.forEach((m, i) => {
        const p = m.p;
        tu[i * 8] = m.msvOff; tu[i * 8 + 1] = m.MpadM / 4;
        tu[i * 8 + 2] = p.tbm | (p.tec << 8) | (p.base << 16) | (p.bias << 24);
        tf[i * 8 + 3] = p.thr - margin; tf[i * 8 + 4] = p.scale; tu[i * 8 + 5] = m.idx;
        tu[i * 8 + 6] = m.ssvOff; tu[i * 8 + 7] = m.MpadS / 4;
      });
      return this.buffer(new Uint8Array(t), GPUBufferUsage.STORAGE);
    };
    // One profile table per kernel, ordered by kernel variant (contiguous ranges).
    const ranges = (keyOf) => {
      const groups = new Map();
      for (const m of meta) { const k = keyOf(m); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(m); }
      const order = [], out = [];
      for (const [key, list] of groups) { out.push({ key, first: order.length, count: list.length }); order.push(...list); }
      return { order, ranges: out };
    };
    const s = ranges(m => `ssv:${m.G}:${m.Bs}`);
    const v = ranges(m => `msv:${m.Bm}`);
    this.ssvRanges = s.ranges; this.msvRanges = v.ranges;
    this.ssvTable = table(s.order); this.msvTable = table(v.order);
    this.ssvOrder = s.order;
    this.msvIndexOf = new Uint32Array(meta.length);    // profile -> row of the MSV table
    v.order.forEach((m, i) => { this.msvIndexOf[m.idx] = i; });
    this.meta = meta;
    this.nprof = profiles.length;
    this.cells = profiles.reduce((a, p) => a + p.M, 0);
    this.costBuf = this.buffer(cost, GPUBufferUsage.STORAGE);
  }

  pipelinesFor(mode) {
    return mode === 'msv' ? this.msvRanges.map(r => r.key) : this.ssvRanges.map(r => r.key);
  }

  // Run the filter for every profile against `seqs` ({off, L, tjb, nullsc}).
  // mode 'ssv' (HMMER's order: SSV, MSV for the undecided pairs) or 'msv' (MSV for all).
  // Returns the result bytes (profile-major, nprof x nseq; xJ or 255 = overflow) and
  // the survivor pairs sorted by (profile, sequence).
  async run(seqs, residues, { mode = 'ssv', chunkResidues = 4096, cap = 1 << 22, wantBytes = true } = {}) {
    const dev = this.device;
    const nseq = seqs.length;
    // sequences sorted by length (long first): similar lengths share a workgroup
    const order = seqs.map((s, i) => i).sort((a, b) => seqs[b].L - seqs[a].L);
    const st = new ArrayBuffer(nseq * 32);
    const su = new Uint32Array(st), sf = new Float32Array(st);
    order.forEach((o, i) => {
      const s = seqs[o];
      su[i * 8] = s.off; su[i * 8 + 1] = s.L; su[i * 8 + 2] = s.tjb; sf[i * 8 + 3] = s.nullsc; su[i * 8 + 4] = o;
    });
    const meanL = residues.length / Math.max(1, nseq);
    const chunk = Math.max(4, Math.round(chunkResidues / meanL / 4) * 4);
    const nchunk = Math.ceil(nseq / chunk);
    const seqBuf = this.buffer(new Uint8Array(st), GPUBufferUsage.STORAGE);
    const resBuf = this.buffer(residues, GPUBufferUsage.STORAGE);
    const stride = (nseq + 3) & ~3;
    const outBytes = Math.max(16, this.nprof * stride);
    const outBuf = dev.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const listBytes = 16 + cap * 16;
    const listBuf = dev.createBuffer({ size: listBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    const temp = [seqBuf, resBuf, outBuf, listBuf];
    const dispatch = (enc, table, key, profBase, x, y) => {
      const pipe = this.pipeline(key);
      const ub = this.buffer(new Uint32Array([nseq, chunk, profBase, cap, stride, 0, 0, 0]), GPUBufferUsage.UNIFORM);
      temp.push(ub);
      const bg = dev.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [table, this.costBuf, resBuf, seqBuf, outBuf, listBuf, ub].map((buffer, binding) => ({ binding, resource: { buffer } })),
      });
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(x, y);
      pass.end();
    };
    const readList = async (n0, words) => {
      const rb = dev.createBuffer({ size: words * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      const enc = dev.createCommandEncoder();
      enc.copyBufferToBuffer(listBuf, n0 * 4, rb, 0, words * 4);
      dev.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      const a = new Uint32Array(rb.getMappedRange().slice(0));
      rb.unmap(); rb.destroy();
      return a;
    };

    const tStart = performance.now();
    let enc = dev.createCommandEncoder();
    const ranges = mode === 'msv' ? this.msvRanges : this.ssvRanges;
    const table = mode === 'msv' ? this.msvTable : this.ssvTable;
    for (const r of ranges)
      for (let first = 0; first < r.count; first += 65535)    // at most 65535 workgroups per dimension
        dispatch(enc, table, r.key, r.first + first, Math.min(65535, r.count - first), nchunk);
    dev.queue.submit([enc.finish()]);
    let head = await readList(0, 4);
    const tFirst = performance.now();
    if (head[1] !== LANES) throw new Error(`subgroup size ${head[1]}, the shaders need ${LANES}`);
    let nmsv = 0;
    if (mode !== 'msv' && head[2] > 0) {
      // MSV for the pairs SSV could not decide, grouped by MSV kernel variant
      nmsv = head[2];
      if (nmsv > cap) throw new Error(`MSV list too small (${nmsv} > ${cap})`);
      const need = await readList(4 + 2 * cap, 2 * nmsv);
      const groups = new Map();
      for (let j = 0; j < nmsv; j++) {
        const m = this.ssvOrder[need[2 * j]];
        if (!groups.has(m.Bm)) groups.set(m.Bm, []);
        groups.get(m.Bm).push(this.msvIndexOf[m.idx], need[2 * j + 1]);
      }
      const list = new Uint32Array(2 * nmsv);
      const parts = [];
      let at = 0;
      for (const [Bm, pairs] of groups) { list.set(pairs, 2 * at); parts.push({ Bm, first: at, count: pairs.length / 2 }); at += pairs.length / 2; }
      dev.queue.writeBuffer(listBuf, (4 + 2 * cap) * 4, list);
      enc = dev.createCommandEncoder();
      for (const part of parts)
        for (let first = 0; first < part.count; first += 65535)
          dispatch(enc, this.msvTable, `msvlist:${part.Bm}`, part.first + first, Math.min(65535, part.count - first), 1);
      dev.queue.submit([enc.finish()]);
      head = await readList(0, 4);
    }
    const n = head[0];
    if (n > cap) throw new Error(`survivor list too small (${n} > ${cap})`);
    const pairs = await readList(4, Math.max(2, 2 * n));
    const keys = new Float64Array(n);
    for (let j = 0; j < n; j++) keys[j] = pairs[2 * j] * 4294967296 + pairs[2 * j + 1];
    keys.sort();
    const survivors = new Uint32Array(2 * n);
    for (let j = 0; j < n; j++) { survivors[2 * j] = Math.floor(keys[j] / 4294967296); survivors[2 * j + 1] = keys[j] % 4294967296; }
    let bytes = null;
    if (wantBytes) {
      const rb = dev.createBuffer({ size: outBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      enc = dev.createCommandEncoder();
      enc.copyBufferToBuffer(outBuf, 0, rb, 0, outBytes);
      dev.queue.submit([enc.finish()]);
      await rb.mapAsync(GPUMapMode.READ);
      const all = new Uint8Array(rb.getMappedRange());
      bytes = new Uint8Array(this.nprof * nseq);
      if (stride === nseq) bytes.set(all.subarray(0, bytes.length));
      else for (let p = 0; p < this.nprof; p++) bytes.set(all.subarray(p * stride, p * stride + nseq), p * nseq);
      rb.unmap(); rb.destroy();
    }
    for (const b of temp) b.destroy();
    return { bytes, survivors, nmsv, tFirst: tFirst - tStart };
  }
}

export { ssvSource, msvSource };
