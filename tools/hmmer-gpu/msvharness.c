/* msvharness: the CPU side of the WebGPU MSV filter trial (HMMER 3.4).
 *
 *   msvharness export  <hmmdb> <seqs.fa> <out.bin>
 *       Profiles (MSV byte parameters, unstriped match costs) and sequences
 *       (digital residues, per-length t_NB/JB/CT byte cost, null score) for the GPU.
 *   msvharness msv     <hmmdb> <seqs.fa> <threads> [gpu.res]
 *       Runs HMMER's own p7_MSVFilter (NEON/SSE) on every (profile, sequence) pair
 *       with <threads> threads and times it. With gpu.res (one byte per pair:
 *       xJ, or 255 = overflow), turns each GPU byte into a score with HMMER's own
 *       formula and compares it bit for bit with the CPU score.
 *   msvharness msvtime <hmmdb> <seqs.fa> <threads> [repeats]
 *       The filter alone, timed, with all profiles converted beforehand.
 *   msvharness search  <hmmdb> <seqs.fa> <threads> <out.tbl> [--cut_ga] [--survivors surv.bin]
 *       hmmsearch's pipeline (MSV, bias, Viterbi, Forward, domains) over all pairs,
 *       or only over the GPU survivors (every sequence is still counted, so Z and
 *       E-values are unchanged). Writes --tblout and --domtblout rows (no headers).
 *
 * Threads take whole HMMs from a shared reader; results are written in HMM order.
 */
#include "p7_config.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <pthread.h>
#include <time.h>

#include "easel.h"
#include "esl_alphabet.h"
#include "esl_gumbel.h"
#include "esl_sq.h"
#include "esl_sqio.h"

#include "hmmer.h"

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec * 1e-9; }
static void die(const char *m) { fprintf(stderr, "msvharness: %s\n", m); exit(1); }

/* ---- shared state ---------------------------------------------------------------- */
static ESL_ALPHABET *abc = NULL;
static ESL_SQ      **seqs = NULL;
static int           nseq = 0;
static P7_HMMFILE   *hfp = NULL;
static int           next_hmm = 0;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

static int mode_cut_ga = 0;
static uint8_t *gpu_res = NULL;      /* msv: nprof x nseq bytes */
static size_t   gpu_res_n = 0;
static uint32_t *surv = NULL;        /* search: survivors sorted by (p, s) */
static uint64_t  nsurv = 0;
static uint64_t *surv_start = NULL;  /* per profile index into surv */
static int       surv_nprof = 0;

typedef struct { char *tbl; size_t tbl_n; char *dom; size_t dom_n;
                 uint64_t pairs, mismatches, overflow, n_past_msv; } RESULT;
static RESULT *results = NULL;
static int     results_cap = 0;

static void load_seqs(const char *path)
{
  ESL_SQFILE *sqfp = NULL;
  if (esl_sqfile_OpenDigital(abc, path, eslSQFILE_UNKNOWN, NULL, &sqfp) != eslOK) die("cannot open sequence file");
  int cap = 1024; seqs = malloc(sizeof(ESL_SQ *) * cap);
  ESL_SQ *sq = esl_sq_CreateDigital(abc);
  int st;
  while ((st = esl_sqio_Read(sqfp, sq)) == eslOK) {
    if (nseq == cap) { cap *= 2; seqs = realloc(seqs, sizeof(ESL_SQ *) * cap); }
    seqs[nseq] = sq; sq->idx = nseq; nseq++;
    sq = esl_sq_CreateDigital(abc);
  }
  if (st != eslEOF) die("sequence parse error");
  esl_sq_Destroy(sq);
  esl_sqfile_Close(sqfp);
}

/* Next HMM from the file, with its index; NULL at end. */
static P7_HMM *next(int *idx)
{
  P7_HMM *hmm = NULL;
  pthread_mutex_lock(&lock);
  int st = p7_hmmfile_Read(hfp, &abc, &hmm);
  if (st == eslOK) {
    *idx = next_hmm++;
    if (*idx >= results_cap) {
      int nc = results_cap ? results_cap * 2 : 1024;
      results = realloc(results, sizeof(RESULT) * nc);
      memset(results + results_cap, 0, sizeof(RESULT) * (nc - results_cap));
      results_cap = nc;
    }
  } else if (st != eslEOF) die("HMM read error");
  pthread_mutex_unlock(&lock);
  return st == eslOK ? hmm : NULL;
}

/* HMMER's own conversion of the MSV byte xJ to a score (msvfilter.c, last lines). */
static float msv_score(int xJ, const P7_OPROFILE *om)
{
  float sc = ((float) (xJ - om->tjb_b) - (float) om->base_b);
  sc /= om->scale_b;
  sc -= 3.0;
  return sc;
}

/* ---- msv: CPU filter over all pairs, optional comparison with the GPU ------------ */
static void *msv_worker(void *arg)
{
  (void) arg;
  P7_BG *bg = p7_bg_Create(abc);
  P7_OMX *ox = p7_omx_Create(200, 0, 0);
  int idx; P7_HMM *hmm;
  while ((hmm = next(&idx)) != NULL) {
    P7_PROFILE  *gm = p7_profile_Create(hmm->M, abc);
    P7_OPROFILE *om = p7_oprofile_Create(hmm->M, abc);
    p7_ProfileConfig(hmm, bg, gm, 100, p7_LOCAL);
    p7_oprofile_Convert(gm, om);
    p7_omx_GrowTo(ox, om->M, 0, 0);
    RESULT r = {0};
    for (int s = 0; s < nseq; s++) {
      float usc;
      p7_oprofile_ReconfigMSVLength(om, seqs[s]->n);
      int st = p7_MSVFilter(seqs[s]->dsq, seqs[s]->n, om, ox, &usc);
      r.pairs++;
      if (st == eslERANGE) r.overflow++;
      if (gpu_res) {
        size_t at = (size_t) idx * nseq + s;
        if (at >= gpu_res_n) die("gpu result file too short");
        uint8_t b = gpu_res[at];
        float gsc = (b == 255) ? eslINFINITY : msv_score(b, om);
        uint32_t u1, u2; memcpy(&u1, &usc, 4); memcpy(&u2, &gsc, 4);
        if (u1 != u2) {
          if (r.mismatches < 5) fprintf(stderr, "MISMATCH hmm %d (%s) seq %d (%s): cpu %.6f gpu %.6f (byte %d)\n",
                                        idx, hmm->name, s, seqs[s]->name, usc, gsc, b);
          r.mismatches++;
        }
      }
    }
    results[idx] = r;
    p7_oprofile_Destroy(om); p7_profile_Destroy(gm); p7_hmm_Destroy(hmm);
  }
  p7_omx_Destroy(ox); p7_bg_Destroy(bg);
  return NULL;
}

/* ---- msvtime: the filter alone, profiles converted beforehand --------------------- */
static P7_OPROFILE **oms = NULL;
static int noms = 0;
static int next_om = 0;
static void *msvtime_worker(void *arg)
{
  uint64_t *ov = arg;
  P7_OMX *ox = p7_omx_Create(200, 0, 0);
  for (;;) {
    int p = __atomic_fetch_add(&next_om, 1, __ATOMIC_RELAXED);
    if (p >= noms) break;
    P7_OPROFILE *om = oms[p];
    p7_omx_GrowTo(ox, om->M, 0, 0);
    for (int s = 0; s < nseq; s++) {
      float usc;
      p7_oprofile_ReconfigMSVLength(om, seqs[s]->n);
      if (p7_MSVFilter(seqs[s]->dsq, seqs[s]->n, om, ox, &usc) == eslERANGE) __atomic_fetch_add(ov, 1, __ATOMIC_RELAXED);
    }
  }
  p7_omx_Destroy(ox);
  return NULL;
}

static void do_msvtime(int nthreads, int reps)
{
  P7_BG *bg = p7_bg_Create(abc);
  P7_HMM *hmm = NULL; int cap = 1024, st;
  oms = malloc(sizeof(P7_OPROFILE *) * cap);
  while ((st = p7_hmmfile_Read(hfp, &abc, &hmm)) == eslOK) {
    P7_PROFILE  *gm = p7_profile_Create(hmm->M, abc);
    P7_OPROFILE *om = p7_oprofile_Create(hmm->M, abc);
    p7_ProfileConfig(hmm, bg, gm, 100, p7_LOCAL);
    p7_oprofile_Convert(gm, om);
    if (noms == cap) { cap *= 2; oms = realloc(oms, sizeof(P7_OPROFILE *) * cap); }
    oms[noms++] = om;
    p7_profile_Destroy(gm); p7_hmm_Destroy(hmm);
  }
  for (int r = 0; r < reps; r++) {
    uint64_t ov = 0;
    next_om = 0;
    double t0 = now();
    pthread_t *t = malloc(sizeof(pthread_t) * nthreads);
    for (int i = 0; i < nthreads; i++) pthread_create(&t[i], NULL, msvtime_worker, &ov);
    for (int i = 0; i < nthreads; i++) pthread_join(t[i], NULL);
    free(t);
    printf("cpu-msv-only: %d profiles x %d seqs, %d threads, %.3f s (overflow %llu)\n",
           noms, nseq, nthreads, now() - t0, (unsigned long long) ov);
  }
}

/* ---- search: hmmsearch's pipeline, all pairs or GPU survivors only ---------------- */
static void *search_worker(void *arg)
{
  (void) arg;
  P7_BG *bg = p7_bg_Create(abc);
  int idx; P7_HMM *hmm;
  while ((hmm = next(&idx)) != NULL) {
    P7_PROFILE  *gm = p7_profile_Create(hmm->M, abc);
    P7_OPROFILE *om = p7_oprofile_Create(hmm->M, abc);
    p7_ProfileConfig(hmm, bg, gm, 100, p7_LOCAL);
    p7_oprofile_Convert(gm, om);
    P7_PIPELINE *pli = p7_pipeline_Create(NULL, om->M, 100, FALSE, p7_SEARCH_SEQS);
    if (mode_cut_ga) {          /* as p7_pipeline_Create does for --cut_ga */
      pli->T        = pli->domT        = 0.0;
      pli->by_E     = pli->dom_by_E    = FALSE;
      pli->incT     = pli->incdomT     = 0.0;
      pli->inc_by_E = pli->incdom_by_E = FALSE;
      pli->use_bit_cutoffs = p7H_GA;
    }
    if (p7_pli_NewModel(pli, om, bg) != eslOK) die(pli->errbuf);
    P7_TOPHITS *th = p7_tophits_Create();

    if (surv) {
      if (idx >= surv_nprof) die("survivor file has fewer profiles than the HMM file");
      uint64_t a = surv_start[idx], b = surv_start[idx + 1];
      /* every sequence is counted (Z, nres), only survivors go through the pipeline */
      for (int s = 0; s < nseq; s++) p7_pli_NewSeq(pli, seqs[s]);
      for (uint64_t j = a; j < b; j++) {
        ESL_SQ *sq = seqs[surv[2 * j + 1]];
        p7_bg_SetLength(bg, sq->n);
        p7_oprofile_ReconfigLength(om, sq->n);
        p7_Pipeline(pli, om, bg, sq, NULL, th);
        p7_pipeline_Reuse(pli);
      }
    } else {
      for (int s = 0; s < nseq; s++) {
        p7_pli_NewSeq(pli, seqs[s]);
        p7_bg_SetLength(bg, seqs[s]->n);
        p7_oprofile_ReconfigLength(om, seqs[s]->n);
        p7_Pipeline(pli, om, bg, seqs[s], NULL, th);
        p7_pipeline_Reuse(pli);
      }
    }
    p7_tophits_SortBySortkey(th);
    p7_tophits_Threshold(th, pli);
    RESULT r = {0};
    FILE *f = open_memstream(&r.tbl, &r.tbl_n);
    p7_tophits_TabularTargets(f, hmm->name, hmm->acc, th, pli, 0);
    fclose(f);
    f = open_memstream(&r.dom, &r.dom_n);
    p7_tophits_TabularDomains(f, hmm->name, hmm->acc, th, pli, 0);
    fclose(f);
    r.n_past_msv = pli->n_past_msv;
    results[idx] = r;
    p7_tophits_Destroy(th); p7_pipeline_Destroy(pli);
    p7_oprofile_Destroy(om); p7_profile_Destroy(gm); p7_hmm_Destroy(hmm);
  }
  p7_bg_Destroy(bg);
  return NULL;
}

static void run_threads(void *(*fn)(void *), int nthreads)
{
  pthread_t *t = malloc(sizeof(pthread_t) * nthreads);
  for (int i = 0; i < nthreads; i++) pthread_create(&t[i], NULL, fn, NULL);
  for (int i = 0; i < nthreads; i++) pthread_join(t[i], NULL);
  free(t);
}

static void *read_file(const char *path, size_t *n)
{
  FILE *f = fopen(path, "rb"); if (!f) die("cannot open input file");
  fseek(f, 0, SEEK_END); *n = ftell(f); fseek(f, 0, SEEK_SET);
  void *b = malloc(*n ? *n : 1);
  if (fread(b, 1, *n, f) != *n) die("short read");
  fclose(f);
  return b;
}

/* ---- export ----------------------------------------------------------------------- */
static void put32(FILE *f, uint32_t v) { fwrite(&v, 4, 1, f); }
static void putf(FILE *f, float v) { fwrite(&v, 4, 1, f); }

static void do_export(const char *out)
{
  FILE *f = fopen(out, "wb"); if (!f) die("cannot write output");
  P7_BG *bg = p7_bg_Create(abc);
  /* header is rewritten at the end, when the profile count is known */
  put32(f, 0x3156534d); put32(f, 0); put32(f, nseq); put32(f, abc->Kp);
  /* sequences: L, t_NB/JB/CT byte cost for this L, null score; then residues */
  P7_OPROFILE *om0 = p7_oprofile_Create(1, abc);
  om0->scale_b = 3.0 / eslCONST_LOG2;
  for (int s = 0; s < nseq; s++) {
    float nullsc;
    p7_oprofile_ReconfigMSVLength(om0, seqs[s]->n);
    p7_bg_SetLength(bg, seqs[s]->n);
    p7_bg_NullOne(bg, seqs[s]->dsq, seqs[s]->n, &nullsc);
    put32(f, seqs[s]->n); put32(f, om0->tjb_b); putf(f, nullsc);
  }
  for (int s = 0; s < nseq; s++) fwrite(seqs[s]->dsq + 1, 1, seqs[s]->n, f);
  p7_oprofile_Destroy(om0);
  /* profiles: M, tbm, tec, base, bias, F1 score threshold (bits), scale; Kp x M costs */
  P7_HMM *hmm = NULL; int nprof = 0, st;
  uint8_t *row = NULL; int rowcap = 0;
  while ((st = p7_hmmfile_Read(hfp, &abc, &hmm)) == eslOK) {
    P7_PROFILE  *gm = p7_profile_Create(hmm->M, abc);
    P7_OPROFILE *om = p7_oprofile_Create(hmm->M, abc);
    p7_ProfileConfig(hmm, bg, gm, 100, p7_LOCAL);
    p7_oprofile_Convert(gm, om);
    int M = om->M, Q = p7O_NQB(M);
    /* pipeline: pass iff P(seq_score) <= F1 = 0.02, seq_score = (usc - nullsc) / log 2 */
    double thr = esl_gumbel_invsurv(0.02, om->evparam[p7_MMU], om->evparam[p7_MLAMBDA]);
    put32(f, M); put32(f, om->tbm_b); put32(f, om->tec_b); put32(f, om->base_b); put32(f, om->bias_b);
    putf(f, (float) thr); putf(f, om->scale_b);
    if (M > rowcap) { rowcap = M; row = realloc(row, M); }
    for (int x = 0; x < abc->Kp; x++) {
      const uint8_t *v = (const uint8_t *) om->rbv[x];   /* Q vectors of 16 bytes, striped */
      for (int k = 1; k <= M; k++) { int q = (k - 1) % Q, z = (k - 1) / Q; row[k - 1] = v[q * 16 + z]; }
      fwrite(row, 1, M, f);
    }
    nprof++;
    p7_oprofile_Destroy(om); p7_profile_Destroy(gm); p7_hmm_Destroy(hmm);
  }
  if (st != eslEOF) die("HMM read error");
  fseek(f, 4, SEEK_SET); put32(f, nprof);
  fclose(f);
  p7_bg_Destroy(bg);
  fprintf(stderr, "exported %d profiles, %d sequences\n", nprof, nseq);
}

int main(int argc, char **argv)
{
  if (argc < 4) die("usage: msvharness export|msv|search <hmmdb> <seqs.fa> ...");
  const char *mode = argv[1];
  char errbuf[eslERRBUFSIZE];
  abc = esl_alphabet_Create(eslAMINO);
  if (p7_hmmfile_Open(argv[2], NULL, &hfp, errbuf) != eslOK) die(errbuf);
  load_seqs(argv[3]);

  if (!strcmp(mode, "export")) { do_export(argv[4]); return 0; }

  int nthreads = atoi(argv[4]);
  if (!strcmp(mode, "msvtime")) { do_msvtime(nthreads, argc > 5 ? atoi(argv[5]) : 3); return 0; }
  if (!strcmp(mode, "msv")) {
    if (argc > 5) gpu_res = read_file(argv[5], &gpu_res_n);
    double t0 = now();
    run_threads(msv_worker, nthreads);
    double t = now() - t0;
    uint64_t pairs = 0, mm = 0, ov = 0;
    for (int i = 0; i < next_hmm; i++) { pairs += results[i].pairs; mm += results[i].mismatches; ov += results[i].overflow; }
    printf("cpu-msv: %d profiles x %d seqs = %llu pairs, %d threads, %.3f s, overflow %llu\n",
           next_hmm, nseq, (unsigned long long) pairs, nthreads, t, (unsigned long long) ov);
    if (gpu_res) {
      if (gpu_res_n != pairs) die("gpu result size != pairs");
      printf("compare: %llu of %llu scores differ (bitwise, float32)\n", (unsigned long long) mm, (unsigned long long) pairs);
      return mm ? 2 : 0;
    }
    return 0;
  }
  if (!strcmp(mode, "search")) {
    const char *out = argv[5];
    for (int i = 6; i < argc; i++) {
      if (!strcmp(argv[i], "--cut_ga")) mode_cut_ga = 1;
      else if (!strcmp(argv[i], "--survivors") && i + 1 < argc) {
        size_t n; uint32_t *b = read_file(argv[++i], &n);
        /* layout: nprof, nsurv, then nsurv (p, s) pairs sorted by p, s */
        surv_nprof = b[0]; nsurv = b[1]; surv = b + 2;
        if (n != 8 + nsurv * 8) die("bad survivor file");
        surv_start = calloc(surv_nprof + 1, sizeof(uint64_t));
        for (uint64_t j = 0; j < nsurv; j++) surv_start[surv[2 * j] + 1]++;
        for (int p = 0; p < surv_nprof; p++) surv_start[p + 1] += surv_start[p];
      }
    }
    double t0 = now();
    run_threads(search_worker, nthreads);
    double t = now() - t0;
    FILE *f = fopen(out, "w"); if (!f) die("cannot write tbl");
    uint64_t past = 0;
    for (int i = 0; i < next_hmm; i++) { if (results[i].tbl_n) fwrite(results[i].tbl, 1, results[i].tbl_n, f); past += results[i].n_past_msv; }
    fclose(f);
    char dom[4096]; snprintf(dom, sizeof dom, "%s.dom", out);
    f = fopen(dom, "w"); if (!f) die("cannot write domtbl");
    for (int i = 0; i < next_hmm; i++) if (results[i].dom_n) fwrite(results[i].dom, 1, results[i].dom_n, f);
    fclose(f);
    printf("search: %d profiles x %d seqs, %d threads, %s, %.3f s, past MSV %llu\n", next_hmm, nseq, nthreads,
           surv ? "GPU survivors only" : "all pairs", t, (unsigned long long) past);
    return 0;
  }
  die("unknown mode");
  return 1;
}
