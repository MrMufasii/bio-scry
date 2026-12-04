// porechop: Porechop_ABI 0.5.0's adapter trimming and read splitting as one C++ program.
//
// Porechop_ABI (Bonenfant et al., a fork of Ryan Wick's Porechop) does its per-read work in
// Python (porechop.py, nanopore_read.py) around one C++ function, adapterAlignment()
// (porechop/src/adapter_align.cpp, alignment.cpp, SeqAn 2). This driver links that same C++
// code and ports the Python around it line for line, so that its output is byte-identical:
//
//   - the adapter database is porechop/adapters.py's ADAPTERS, generated into
//     porechop-adapters.inc by porechop-adapters.py (same sets, same order);
//   - alignment results go through the same text round trip as the ctypes wrapper
//     (std::to_string's "%f", then strtod, which is what Python's float() returns);
//   - Python's slice semantics (negative ends) are kept where upstream relies on them
//     (end trimming of reads shorter than --end_size).
//
// Differences: reads are streamed in batches instead of loaded whole (so the log gives its
// counts at the end), work is spread over pthreads per read, and the ab initio adapter
// inference (-abi), barcode binning (-b) and directory input are not included; adapters
// inferred elsewhere can be given with -cap (Porechop_ABI's custom adapter file).
//
// Copyright of the ported logic: Ryan Wick 2017-2022, Quentin Bonenfant 2020-2022; GPL-3.0.

#include "adapter_align.h"

#include <zlib.h>
#include <pthread.h>

#include <algorithm>
#include <atomic>
#include <climits>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <set>
#include <string>
#include <vector>
#include <sys/stat.h>
#include <unistd.h>

struct BuiltinAdapter {
    const char *name;
    int has_start; const char *start_name, *start_seq;
    int has_end; const char *end_name, *end_seq;
};
#include "porechop-adapters.inc"

#define VERSION "0.5.0"

// ---------------------------------------------------------------------------------------------
// Options (defaults as in Porechop_ABI's arg_parser.py)

static struct {
    std::string input, output, format = "auto", custom_adapters;
    int verbosity = 1, threads = 1;
    bool discard_database = false;
    double adapter_threshold = 90.0;
    long check_reads = 10000;
    int scoring[4] = {3, -6, -5, -2};
    long end_size = 150, min_trim_size = 4, extra_end_trim = 2;
    double end_threshold = 75.0;
    bool no_split = false, discard_middle = false;
    double middle_threshold = 90.0;
    long extra_middle_trim_good_side = 10, extra_middle_trim_bad_side = 100;
    long min_split_read_size = 1000;
    bool prefilter = true;
} opt;

static FILE *LOG = stdout;

[[noreturn]] static void die(const std::string &msg) {
    fprintf(stderr, "%s\n", msg.c_str());
    exit(1);
}

// ---------------------------------------------------------------------------------------------
// Python helpers

// s[a:b] with Python's rules for negative and out-of-range indices.
static std::string pyslice(const std::string &s, long a, long b) {
    long n = (long)s.size();
    if (a < 0) { a += n; if (a < 0) a = 0; } else if (a > n) a = n;
    if (b < 0) { b += n; if (b < 0) b = 0; } else if (b > n) b = n;
    return b > a ? s.substr(a, b - a) : std::string();
}

// str.strip() for ASCII text: Python's whitespace (includes \x1c-\x1f).
static inline bool pyspace(unsigned char c) {
    return c == ' ' || (c >= '\t' && c <= '\r') || (c >= 0x1c && c <= 0x1f);
}
static std::string pystrip(const char *p, size_t n) {
    size_t a = 0, b = n;
    while (a < b && pyspace(p[a])) ++a;
    while (b > a && pyspace(p[b - 1])) --b;
    return std::string(p + a, b - a);
}

// '{:,}'.format(n)
static std::string int_to_str(long n) {
    std::string s = std::to_string(n < 0 ? -n : n), r;
    int c = 0;
    for (long i = (long)s.size() - 1; i >= 0; --i) {
        r.insert(r.begin(), s[i]);
        if (++c % 3 == 0 && i > 0) r.insert(r.begin(), ',');
    }
    return n < 0 ? "-" + r : r;
}

static std::string rjust(const std::string &s, size_t w) { return s.size() >= w ? s : std::string(w - s.size(), ' ') + s; }
static std::string ljust(const std::string &s, size_t w) { return s.size() >= w ? s : s + std::string(w - s.size(), ' '); }

static std::string fmt1(double x) { char b[64]; snprintf(b, sizeof b, "%.1f", x); return b; }

// ---------------------------------------------------------------------------------------------
// Adapters (adapters.py)

struct Seq { bool has = false; std::string name, seq; };

struct AdapterSet {
    std::string name;
    Seq start, end;
    double best_start = 0.0, best_end = 0.0;
    double best_start_or_end() const { return std::max(best_start, best_end); }
};

static std::vector<AdapterSet> ADAPTERS;

static AdapterSet make_set(const std::string &name, const Seq &s, const Seq &e) {
    AdapterSet a; a.name = name; a.start = s; a.end = e; return a;
}
static Seq seq_of(const std::string &n, const std::string &s) { Seq q; q.has = true; q.name = n; q.seq = s; return q; }

static const AdapterSet *find_adapter(const std::string &name) {
    for (auto &a : ADAPTERS) if (a.name == name) return &a;
    die("Error: adapter not found: " + name);
}

static std::string two_digits(int n) { char b[16]; snprintf(b, sizeof b, "%02d", n); return b; }

static AdapterSet make_full_native_barcode_adapter(int n) {
    const AdapterSet *b = find_adapter("Barcode " + std::to_string(n) + " (reverse)");
    std::string s = "AATGTACTTCGTTCAGTTACGTATTGCTAAGGTTAA" + b->start.seq + "CAGCACCT";
    std::string e = "AGGTGCTG" + b->end.seq + "TTAACCTTAGCAATACGTAACTGAACGAAGT";
    return make_set("Native barcoding " + std::to_string(n) + " (full sequence)",
                    seq_of("NB" + two_digits(n) + "_start", s), seq_of("NB" + two_digits(n) + "_end", e));
}
static AdapterSet make_rapid_barcode_adapter(int n, bool is_new) {
    const AdapterSet *b = find_adapter("Barcode " + std::to_string(n) + " (forward)");
    std::string s = std::string("AATGTACTTCGTTCAGTTACG") + (is_new ? "GCTTGGGTGTTTAACC" : "TATTGCT") +
                    b->start.seq + "GTTTTCGCATTTATCGTGAAACGCTTTCGCGTTTTTCGTGCGCCGCTTCA";
    return make_set("Rapid barcoding " + std::to_string(n) + (is_new ? " (full sequence, new)" : " (full sequence, old)"),
                    seq_of("RB" + two_digits(n) + "_full", s), Seq());
}

// parse_adapter_file.py: name / start / end lines, repeated; empty line = no sequence.
static void load_custom_adapters(const std::string &path) {
    FILE *f = fopen(path.c_str(), "r");
    if (!f) die("Error: could not open " + path);
    std::vector<std::string> lines;
    char *line = NULL; size_t cap = 0; ssize_t n;
    while ((n = getline(&line, &cap, f)) > 0) {
        std::string s(line, n);
        if (!s.empty() && s.back() == '\n') s.pop_back();
        lines.push_back(s);
    }
    free(line); fclose(f);
    auto dna = [](const std::string &s) {
        if (s.empty()) return false;
        for (char c : s) if (!strchr("ATCG", c)) return false;
        return true;
    };
    for (size_t i = 0; i + 3 <= lines.size(); i += 3) {
        const std::string &name = lines[i], &st = lines[i + 1], &en = lines[i + 2];
        if ((!st.empty() && !dna(st)) || (!en.empty() && !dna(en)))
            die("/!\\\tINVALID FORMAT\n/!\\\tUnable to parse DNA sequences from inputs");
        ADAPTERS.push_back(make_set(name, st.empty() ? Seq() : seq_of(name + "_Top", st),
                                    en.empty() ? Seq() : seq_of(name + "_Bottom", en)));
    }
}

// ---------------------------------------------------------------------------------------------
// Alignment: upstream adapterAlignment() and nanopore_read.py's align_adapter()

struct Aln { double full, partial; long read_start, read_end; };

static Aln align_adapter(const std::string &read, const std::string &adapter) {
    char *res = adapterAlignment(const_cast<char *>(read.c_str()), const_cast<char *>(adapter.c_str()),
                                 opt.scoring[0], opt.scoring[1], opt.scoring[2], opt.scoring[3]);
    // "readStart,readEnd,adapterStart,adapterEnd,rawScore,alignedRegionPctId,fullAdapterPctId"
    const char *f[7]; int k = 0; f[k++] = res;
    for (char *p = res; *p && k < 7; ++p) if (*p == ',') { *p = 0; f[k++] = p + 1; }
    Aln a;
    a.read_start = strtol(f[0], NULL, 10);
    if (a.read_start == -1) {
        a.read_end = 0; a.partial = 0.0; a.full = 0.0;
    } else {
        a.read_end = strtol(f[1], NULL, 10) + 1;
        a.partial = strtod(f[5], NULL);
        a.full = strtod(f[6], NULL);
    }
    freeCString(res);
    return a;
}

// ---------------------------------------------------------------------------------------------
// Reads (nanopore_read.py)

struct Read {
    std::string name, seq, quals;
    bool rna = false;
    long start_trim = 0, end_trim = 0;
    bool middle = false;
    std::vector<std::pair<long, long>> middle_trims;  // range(trim_start, trim_end) of each hit
    std::string out;                                  // formatted output record(s)
};

static void init_read(Read &r, std::string name, std::string seq, std::string quals) {
    r.name = std::move(name);
    for (auto &c : seq) if (c >= 'a' && c <= 'z') c -= 32;
    long nu = 0, nt = 0;
    for (char c : seq) { nu += c == 'U'; nt += c == 'T'; }
    r.rna = nu > nt;
    if (r.rna) for (auto &c : seq) if (c == 'U') c = 'T';
    if (quals.size() < seq.size()) quals.append(seq.size() - quals.size(), '+');
    r.seq = std::move(seq);
    r.quals = std::move(quals);
}

static std::string trimmed(const Read &r, const std::string &s) {
    if (!r.start_trim && !r.end_trim) return s;
    return pyslice(s, r.start_trim, (long)s.size() - r.end_trim);
}

// The trimming state shared by all reads once the adapter sets are known.
static std::vector<AdapterSet> matching_sets;
static std::vector<std::pair<std::string, std::string>> middle_adapters;
static std::set<std::string> start_sequence_names, end_sequence_names;
static bool out_fasta;

static void find_start_trim(Read &r) {
    std::string s = pyslice(r.seq, 0, opt.end_size);
    for (auto &a : matching_sets) {
        if (!a.start.has) continue;
        Aln x = align_adapter(s, a.start.seq);
        if (x.partial > opt.end_threshold && x.read_end != opt.end_size &&
            x.read_end - x.read_start >= opt.min_trim_size)
            r.start_trim = std::max(r.start_trim, x.read_end + opt.extra_end_trim);
    }
}

static void find_end_trim(Read &r) {
    std::string s = pyslice(r.seq, -opt.end_size, (long)r.seq.size());
    for (auto &a : matching_sets) {
        if (!a.end.has) continue;
        Aln x = align_adapter(s, a.end.seq);
        if (x.partial > opt.end_threshold && x.read_start != 0 &&
            x.read_end - x.read_start >= opt.min_trim_size)
            r.end_trim = std::max(r.end_trim, (opt.end_size - x.read_start) + opt.extra_end_trim);
    }
}

// --- Exact prefilter for the middle-adapter search ---------------------------------------
//
// Upstream aligns every adapter against the whole read (SeqAn global alignment with free end
// gaps and a full traceback), which is nearly all of Porechop's run time; almost always the
// result is below --middle_threshold and is thrown away. The filter below skips those
// alignments only when no alignment of the adapter can reach the threshold, so the output is
// unchanged; whenever it cannot rule a hit out, the read is aligned by upstream's code.
//
// Bounds. Upstream's identity is M / L over the adapter's span of the alignment (L columns
// from the adapter's first to last base, M of them identical). With identity >= t:
//   (1) the span has E = L - M <= m (1/t - 1) error columns (M <= m, the adapter length), so
//       if the adapter is cut into E + 1 pieces, one piece is matched exactly (each error
//       column touches at most one piece): an exact q-mer seed, q = the shortest piece;
//   (2) the span's columns score at least M*match + E*worst >= (t*match + (1-t)*worst) * m,
//       worst = the lowest of mismatch / gap open / gap extend / 0 (end gaps are free), and
//       they lie within E bases of the seed's diagonal, so a local alignment (Gotoh,
//       Smith-Waterman) of the adapter against that window scores at least as much.
// A read is aligned by SeqAn unless no seed passes (2). Reads are compared in SeqAn's Dna5
// alphabet (A C G T, U as T, anything else N; masked '-' is N), and N matches nothing in the
// adapters (adapters with other letters are always aligned).

struct MidFilter {
    bool on = false;
    long m = 0, E = 0, min_score = 0;
    int q = 0;
    std::vector<long> offsets;  // piece starts
};
static std::vector<MidFilter> mid_filters;
// seed q-mer (2-bit code) -> (adapter index, piece offset); one table per seed length
struct SeedTable { int q; std::vector<uint64_t> bits; std::vector<std::pair<uint32_t, std::pair<int, long>>> hits; };
static std::vector<SeedTable> seed_tables;

static inline int code2(char c) {
    switch (c) { case 'A': return 0; case 'C': return 1; case 'G': return 2; case 'T': return 3; default: return -1; }
}

static void setup_middle_filter() {
    double t = (opt.middle_threshold - 1e-6) / 100.0;  // margin for the "%f" round trip
    int worst = std::min({opt.scoring[1], opt.scoring[2], opt.scoring[3], 0});
    double coef = t * opt.scoring[0] + (1 - t) * worst;
    for (size_t a = 0; a < middle_adapters.size(); ++a) {
        const std::string &s = middle_adapters[a].second;
        MidFilter f; f.m = (long)s.size();
        bool acgt = !s.empty();
        for (char c : s) acgt &= code2(c) >= 0;
        if (acgt && t > 0 && coef > 0 && opt.scoring[0] > 0) {
            f.E = (long)std::floor(f.m * (1.0 / t - 1.0) + 1e-6);
            long pieces = f.E + 1, q = f.m / pieces;
            f.min_score = (long)std::ceil(coef * f.m - 1e-6);
            if (q >= 6) {
                f.on = true; f.q = (int)std::min(q, 12L);
                for (long i = 0; i < pieces; ++i) f.offsets.push_back(i * f.m / pieces);
            }
        }
        mid_filters.push_back(f);
        if (!f.on) continue;
        SeedTable *tab = NULL;
        for (auto &st : seed_tables) if (st.q == f.q) tab = &st;
        if (!tab) { seed_tables.push_back(SeedTable()); tab = &seed_tables.back(); tab->q = f.q; tab->bits.assign(((size_t)1 << (2 * f.q)) / 64 + 1, 0); }
        for (long o : f.offsets) {
            uint32_t code = 0;
            for (int i = 0; i < f.q; ++i) code = (code << 2) | code2(s[o + i]);
            tab->bits[code >> 6] |= (uint64_t)1 << (code & 63);
            tab->hits.push_back({code, {(int)a, o}});
        }
    }
    for (auto &st : seed_tables) std::sort(st.hits.begin(), st.hits.end());
}

// Best local alignment score (Gotoh; a gap of k costs open + (k-1) * extend, which is never
// more than SeqAn's charge) of adapter a against norm[lo, hi).
static long local_score(const std::string &a, const char *r, long n) {
    const long NEG = LONG_MIN / 4;
    const int M = opt.scoring[0], X = opt.scoring[1], O = opt.scoring[2], G = opt.scoring[3];
    long m = (long)a.size(), best = 0;
    std::vector<long> H(m + 1, 0), F(m + 1, NEG);  // column over the adapter, per read base
    for (long j = 0; j < n; ++j) {
        long diag = 0, Hup = 0, E = NEG;  // H[i-1][j-1], H[i-1][j], gap along the adapter
        for (long i = 1; i <= m; ++i) {
            long Hleft = H[i];                                          // H[i][j-1]
            F[i] = std::max(Hleft + O, F[i] + G);                       // gap in the adapter
            E = std::max(Hup + O, E + G);                               // gap in the read
            long h = std::max({0L, diag + (a[i - 1] == r[j] ? M : X), F[i], E});
            diag = Hleft; H[i] = h; Hup = h;
            if (h > best) best = h;
        }
    }
    return best;
}

static void find_middle_adapters(Read &r) {
    std::string masked = trimmed(r, r.seq);
    long n = (long)masked.size();
    std::string norm(masked);
    for (auto &c : norm) c = c == 'U' ? 'T' : code2(c) >= 0 ? c : 'N';
    // seed diagonals (read position of the adapter's first base) per adapter
    std::vector<std::vector<long>> diag(middle_adapters.size());
    if (opt.prefilter) for (auto &st : seed_tables) {
        uint32_t code = 0, mask = (uint32_t)(((uint64_t)1 << (2 * st.q)) - 1);
        int len = 0;
        for (long j = 0; j < n; ++j) {
            int c = code2(norm[j]);
            if (c < 0) { len = 0; code = 0; continue; }
            code = ((code << 2) | c) & mask;
            if (++len < st.q) continue;
            if (!(st.bits[code >> 6] >> (code & 63) & 1)) continue;
            auto it = std::lower_bound(st.hits.begin(), st.hits.end(), std::make_pair(code, std::make_pair(-1, -1L)));
            for (; it != st.hits.end() && it->first == code; ++it)
                diag[it->second.first].push_back(j - st.q + 1 - it->second.second);
        }
    }
    for (size_t k = 0; k < middle_adapters.size(); ++k) {
        auto &ad = middle_adapters[k];
        const MidFilter &f = mid_filters[k];
        if (f.on && opt.prefilter) { std::sort(diag[k].begin(), diag[k].end()); diag[k].erase(std::unique(diag[k].begin(), diag[k].end()), diag[k].end()); }
        for (;;) {
            if (f.on && opt.prefilter) {
                bool possible = false;
                for (long d : diag[k]) {
                    long lo = std::max(0L, d - f.E), hi = std::min(n, d + f.m + f.E);
                    if (hi > lo && local_score(ad.second, norm.data() + lo, hi - lo) >= f.min_score) { possible = true; break; }
                }
                if (!possible) break;
            }
            Aln x = align_adapter(masked, ad.second);
            if (!(x.full >= opt.middle_threshold)) break;
            for (long i = x.read_start; i < x.read_end; ++i) masked[i] = '-', norm[i] = 'N';
            r.middle = true;
            long ts = x.read_start - (start_sequence_names.count(ad.first) ? opt.extra_middle_trim_bad_side
                                                                           : opt.extra_middle_trim_good_side);
            long te = x.read_end + (end_sequence_names.count(ad.first) ? opt.extra_middle_trim_bad_side
                                                                       : opt.extra_middle_trim_good_side);
            r.middle_trims.push_back({ts, te});
        }
    }
}

static void add_line_breaks(std::string &o, const std::string &s, size_t w) {
    if (s.empty()) { o += '\n'; return; }
    for (size_t p = 0; p < s.size(); p += w) { o.append(s, p, w); o += '\n'; }
}

static std::string to_rna(std::string s) { for (auto &c : s) if (c == 'T') c = 'U'; return s; }

static std::string number_name(const std::string &name, int n) {
    size_t sp = name.find(' ');
    if (sp == std::string::npos) return name + "_" + std::to_string(n);
    return name.substr(0, sp) + "_" + std::to_string(n) + " " + name.substr(sp + 1);
}

static void record(std::string &o, const std::string &name, const std::string &seq, const std::string &q, bool rna) {
    if (out_fasta) {
        o += '>'; o += name; o += '\n';
        add_line_breaks(o, rna ? to_rna(seq) : seq, 70);
    } else {
        o += '@'; o += name; o += '\n'; o += rna ? to_rna(seq) : seq; o += "\n+\n"; o += q; o += '\n';
    }
}

static void format_read(Read &r) {
    r.out.clear();
    if (!r.middle) {
        std::string s = trimmed(r, r.seq);
        if (s.empty()) return;
        record(r.out, r.name, s, out_fasta ? std::string() : trimmed(r, r.quals), r.rna);
        return;
    }
    if (opt.discard_middle) return;
    std::string s = trimmed(r, r.seq), q = trimmed(r, r.quals);
    long n = (long)s.size();
    std::vector<char> cut(n, 0);
    for (auto &t : r.middle_trims)
        for (long i = std::max(0L, t.first); i < std::min(n, t.second); ++i) cut[i] = 1;
    int part = 0;
    long i = 0;
    while (i < n) {
        while (i < n && cut[i]) ++i;
        long a = i;
        while (i < n && !cut[i]) ++i;
        if (i > a && i - a >= opt.min_split_read_size)
            record(r.out, number_name(r.name, ++part), s.substr(a, i - a), q.substr(a, i - a), r.rna);
    }
}

static void process_read(Read &r) {
    if (!matching_sets.empty()) {
        find_start_trim(r);
        find_end_trim(r);
        if (!opt.no_split) find_middle_adapters(r);
    }
    format_read(r);
}

// ---------------------------------------------------------------------------------------------
// Input: FASTA/FASTQ, gzipped or not (misc.py's load_fasta / load_fastq, streamed)

struct Reader {
    gzFile gz;
    std::vector<char> buf;
    size_t pos = 0, len = 0;
    bool eof = false;
    bool fasta = false;
    bool have_pending = false; std::string pending;  // FASTA: next header line

    explicit Reader(const std::string &path) : buf(4 << 20) {
        gz = gzopen(path.c_str(), "rb");
        if (!gz) die("Error: could not find " + path);
        gzbuffer(gz, 1 << 20);
    }
    ~Reader() { gzclose(gz); }

    bool fill() {
        if (eof) return false;
        if (pos > 0) { memmove(buf.data(), buf.data() + pos, len - pos); len -= pos; pos = 0; }
        if (len == buf.size()) buf.resize(buf.size() * 2);
        int n = gzread(gz, buf.data() + len, (unsigned)std::min(buf.size() - len, (size_t)INT_MAX));
        if (n < 0) die("Error: could not read the input");
        if (n == 0) { eof = true; return false; }
        len += n;
        return true;
    }
    // One line without its '\n' (\r and other whitespace are removed by pystrip later).
    bool line(std::string &out) {
        for (;;) {
            char *s = buf.data() + pos, *nl = (char *)memchr(s, '\n', len - pos);
            if (nl) { out = pystrip(s, nl - s); pos = nl - buf.data() + 1; return true; }
            if (!fill()) {
                if (pos < len) { out = pystrip(buf.data() + pos, len - pos); pos = len; return true; }
                return false;
            }
        }
    }
    int first_char() {
        while (pos == len) if (!fill()) return -1;
        return (unsigned char)buf[pos];
    }
    bool next(Read &r) {
        std::string h, s, sp, q;
        if (!fasta) {
            if (!line(h)) return false;
            if (!line(s) || !line(sp) || !line(q)) die("\nError: input could not be parsed - is it formatted correctly?");
            init_read(r, h.substr(std::min<size_t>(1, h.size())), std::move(s), std::move(q));
            return true;
        }
        std::string l;
        if (!have_pending) {
            for (;;) {
                if (!line(l)) return false;
                if (!l.empty() && l[0] == '>') break;
            }
            pending = l.substr(1); have_pending = true;
        }
        std::string name = pending, seq;
        have_pending = false;
        while (line(l)) {
            if (l.empty()) continue;
            if (l[0] == '>') { pending = l.substr(1); have_pending = true; break; }
            seq += l;
        }
        if (name.empty()) return next(r);  // upstream skips records with empty headers ("if name:")
        init_read(r, name, std::move(seq), std::string());
        return true;
    }
};

// ---------------------------------------------------------------------------------------------
// Worker threads: run job(i, thread) for i in [0, n) over a persistent pool.

struct Pool {
    int n = 0;
    std::vector<pthread_t> th;
    pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
    pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
    long gen = 0; int busy = 0; bool quit = false;
    std::function<void(size_t, int)> job;
    std::atomic<size_t> next{0};
    size_t count = 0;
};
static Pool pool;

struct WorkerArg { int id; };

static void *worker(void *arg) {
    int id = ((WorkerArg *)arg)->id;
    long seen = 0;
    for (;;) {
        pthread_mutex_lock(&pool.mu);
        while (pool.gen == seen && !pool.quit) pthread_cond_wait(&pool.cv, &pool.mu);
        if (pool.quit) { pthread_mutex_unlock(&pool.mu); return NULL; }
        seen = pool.gen;
        pthread_mutex_unlock(&pool.mu);
        for (size_t i; (i = pool.next.fetch_add(1)) < pool.count;) pool.job(i, id);
        pthread_mutex_lock(&pool.mu);
        if (--pool.busy == 0) pthread_cond_broadcast(&pool.cv);
        pthread_mutex_unlock(&pool.mu);
    }
}

static std::vector<WorkerArg> worker_args;

static void pool_start(int n) {
    pool.n = n;
    if (n <= 1) return;
    pool.th.resize(n); worker_args.resize(n);
    for (int i = 0; i < n; ++i) {
        worker_args[i].id = i;
        if (pthread_create(&pool.th[i], NULL, worker, &worker_args[i])) die("Error: cannot start a thread");
    }
}
static void pool_submit(size_t count, std::function<void(size_t, int)> job) {
    if (pool.n <= 1) { pool.job = job; pool.count = count; return; }  // runs in pool_wait
    pthread_mutex_lock(&pool.mu);
    pool.job = std::move(job); pool.count = count; pool.next = 0; pool.busy = pool.n; ++pool.gen;
    pthread_cond_broadcast(&pool.cv);
    pthread_mutex_unlock(&pool.mu);
}
static void pool_wait() {
    if (pool.n <= 1) { for (size_t i = 0; i < pool.count; ++i) pool.job(i, 0); return; }
    pthread_mutex_lock(&pool.mu);
    while (pool.busy) pthread_cond_wait(&pool.cv, &pool.mu);
    pthread_mutex_unlock(&pool.mu);
}
static void pool_stop() {
    if (pool.n <= 1) return;
    pthread_mutex_lock(&pool.mu); pool.quit = true; pthread_cond_broadcast(&pool.cv); pthread_mutex_unlock(&pool.mu);
    for (auto &t : pool.th) pthread_join(t, NULL);
}

// ---------------------------------------------------------------------------------------------
// Steps of porechop.py's main()

static void bold(const std::string &s) { fprintf(LOG, "%s\n", s.c_str()); }

// find_matching_adapter_sets
static std::vector<AdapterSet> find_matching_adapter_sets(std::vector<Read> &check, std::vector<AdapterSet> &search) {
    if (opt.verbosity > 0) bold("Looking for known adapter sets");
    int nt = std::max(1, pool.n);
    std::vector<std::vector<double>> best(nt, std::vector<double>(2 * search.size(), 0.0));
    pool_submit(check.size(), [&](size_t i, int t) {
        Read &r = check[i];
        std::string s = pyslice(r.seq, 0, opt.end_size), e = pyslice(r.seq, -opt.end_size, (long)r.seq.size());
        for (size_t k = 0; k < search.size(); ++k) {
            if (search[k].start.has)
                best[t][2 * k] = std::max(best[t][2 * k], align_adapter(s, search[k].start.seq).full);
            if (search[k].end.has)
                best[t][2 * k + 1] = std::max(best[t][2 * k + 1], align_adapter(e, search[k].end.seq).full);
        }
    });
    pool_wait();
    std::vector<AdapterSet> found;
    for (size_t k = 0; k < search.size(); ++k) {
        for (int t = 0; t < nt; ++t) {
            search[k].best_start = std::max(search[k].best_start, best[t][2 * k]);
            search[k].best_end = std::max(search[k].best_end, best[t][2 * k + 1]);
        }
        if (search[k].best_start_or_end() >= opt.adapter_threshold) found.push_back(search[k]);
    }
    return found;
}

static void fix_up_1d2_sets(std::vector<AdapterSet> &m) {
    const AdapterSet *p1 = NULL, *p2 = NULL, *sqk = NULL;
    for (auto &a : m) {
        if (a.name == "1D^2 part 1" && !p1) p1 = &a;
        if (a.name == "1D^2 part 2" && !p2) p2 = &a;
        if (a.name == "SQK-MAP006 Short" && !sqk) sqk = &a;
    }
    if (!(p1 && p2 && sqk)) return;
    double s = sqk->best_start_or_end();
    if (p1->best_start_or_end() >= s && p2->best_start_or_end() >= s)
        m.erase(std::remove_if(m.begin(), m.end(), [](const AdapterSet &a) { return a.name == "SQK-MAP006 Short"; }), m.end());
}

// textwrap.TextWrapper(width).wrap() for the table cells (whitespace-separated words, long
// words broken)
static std::vector<std::string> wrap(const std::string &text, size_t w) {
    std::vector<std::string> words, out;
    std::string cur;
    for (size_t i = 0; i <= text.size(); ++i) {
        if (i == text.size() || text[i] == ' ') { if (!cur.empty()) words.push_back(cur); cur.clear(); }
        else cur += text[i];
    }
    std::string line;
    for (auto wd : words) {
        while (wd.size() > w) {
            if (!line.empty()) { out.push_back(line); line.clear(); }
            out.push_back(wd.substr(0, w)); wd = wd.substr(w);
        }
        if (line.empty()) line = wd;
        else if (line.size() + 1 + wd.size() <= w) line += " " + wd;
        else { out.push_back(line); line = wd; }
    }
    if (!line.empty()) out.push_back(line);
    return out;
}

// display_adapter_set_results: misc.print_table(alignments='LRR', fixed_col_widths=[35, 8, 8])
static void display_adapter_set_results(const std::vector<AdapterSet> &search) {
    if (opt.verbosity < 1) return;
    std::vector<std::vector<std::string>> table = {{"Set", "Best read start %ID", "Best read end %ID"}};
    for (auto &a : search) table.push_back({a.name, fmt1(a.best_start), fmt1(a.best_end)});
    const size_t widths[3] = {35, 8, 8};
    const char align[3] = {'L', 'R', 'R'};
    for (size_t i = 0; i < table.size(); ++i) {
        std::vector<std::vector<std::string>> cells;
        size_t rows = 0;
        for (int c = 0; c < 3; ++c) { cells.push_back(wrap(table[i][c], widths[c])); rows = std::max(rows, cells.back().size()); }
        if (i == 0)
            for (auto &c : cells) c.insert(c.begin(), rows - c.size(), std::string());
        for (size_t j = 0; j < rows; ++j) {
            std::string line = "  ";
            for (int c = 0; c < 3; ++c) {
                std::string v = j < cells[c].size() ? cells[c][j] : std::string();
                if (c) line += "   ";
                line += (align[c] == 'L' || i == 0) ? ljust(v, widths[c]) : rjust(v, widths[c]);
            }
            fprintf(LOG, "%s\n", line.c_str());
        }
    }
}

static void add_full_barcode_adapter_sets(std::vector<AdapterSet> &m) {
    std::set<std::string> names;
    for (auto &a : m) names.insert(a.name);
    for (int i = 1; i < 97; ++i) {
        std::string n = std::to_string(i);
        if (names.count("SQK-NSK007") && names.count("Barcode " + n + " (reverse)"))
            m.push_back(make_full_native_barcode_adapter(i));
        if (names.count("Rapid") && names.count("Barcode " + n + " (forward)")) {
            if (names.count("RBK004_upstream")) m.push_back(make_rapid_barcode_adapter(i, true));
            else if (names.count("SQK-NSK007")) m.push_back(make_rapid_barcode_adapter(i, false));
        }
    }
}

// ---------------------------------------------------------------------------------------------

static void usage() {
    fprintf(stderr,
        "porechop " VERSION " (Porechop_ABI's trimming and splitting in C++)\n"
        "Usage: porechop -i reads.fastq[.gz] [-o out.fastq[.gz]] [options]\n"
        "  -i, --input FILE           FASTA/FASTQ input (gzip or not)\n"
        "  -o, --output FILE          output (default: stdout)\n"
        "  --format FMT               auto, fasta, fastq, fasta.gz, fastq.gz (default: auto)\n"
        "  -v, --verbosity N          0 or 1 (default: 1)\n"
        "  -t, --threads N            threads (default: 1)\n"
        "  -cap, --custom_adapters F  custom adapter file (name / start / end lines)\n"
        "  -ddb, --discard_database   ignore Porechop's adapter database (needs -cap)\n"
        "  --adapter_threshold X      (90.0)    --check_reads N         (10000)\n"
        "  --scoring_scheme M,X,O,E   (3,-6,-5,-2)\n"
        "  --end_size N               (150)     --min_trim_size N       (4)\n"
        "  --extra_end_trim N         (2)       --end_threshold X       (75.0)\n"
        "  --no_split  --discard_middle         --middle_threshold X    (90.0)\n"
        "  --extra_middle_trim_good_side N (10) --extra_middle_trim_bad_side N (100)\n"
        "  --min_split_read_size N    (1000)\n"
        "  --no_prefilter             align every middle adapter as upstream does (same output, slower)\n"
        "Not included: -abi/--ab_initio (adapter inference), -b/--barcode_dir, directory input.\n");
}

static void parse_args(int argc, char **argv) {
    auto need = [&](int &i) -> std::string {
        if (i + 1 >= argc) die(std::string("Error: ") + argv[i] + " needs a value");
        return argv[++i];
    };
    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        if (a == "-h" || a == "--help") { usage(); exit(0); }
        else if (a == "--version") { printf("%s\n", VERSION); exit(0); }
        else if (a == "-i" || a == "--input") opt.input = need(i);
        else if (a == "-o" || a == "--output") opt.output = need(i);
        else if (a == "--format") opt.format = need(i);
        else if (a == "-v" || a == "--verbosity") opt.verbosity = atoi(need(i).c_str());
        else if (a == "-t" || a == "--threads") opt.threads = atoi(need(i).c_str());
        else if (a == "-cap" || a == "--custom_adapters") opt.custom_adapters = need(i);
        else if (a == "-ddb" || a == "--discard_database") opt.discard_database = true;
        else if (a == "--adapter_threshold") opt.adapter_threshold = atof(need(i).c_str());
        else if (a == "--check_reads") opt.check_reads = atol(need(i).c_str());
        else if (a == "--scoring_scheme") {
            std::string s = need(i);
            if (sscanf(s.c_str(), "%d,%d,%d,%d", &opt.scoring[0], &opt.scoring[1], &opt.scoring[2], &opt.scoring[3]) != 4)
                die("Error: incorrectly formatted scoring scheme, expected 4 values.");
        }
        else if (a == "--end_size") opt.end_size = atol(need(i).c_str());
        else if (a == "--min_trim_size") opt.min_trim_size = atol(need(i).c_str());
        else if (a == "--extra_end_trim") opt.extra_end_trim = atol(need(i).c_str());
        else if (a == "--end_threshold") opt.end_threshold = atof(need(i).c_str());
        else if (a == "--no_split") opt.no_split = true;
        else if (a == "--discard_middle") opt.discard_middle = true;
        else if (a == "--middle_threshold") opt.middle_threshold = atof(need(i).c_str());
        else if (a == "--extra_middle_trim_good_side") opt.extra_middle_trim_good_side = atol(need(i).c_str());
        else if (a == "--extra_middle_trim_bad_side") opt.extra_middle_trim_bad_side = atol(need(i).c_str());
        else if (a == "--no_prefilter") opt.prefilter = false;
        else if (a == "--min_split_read_size") opt.min_split_read_size = atol(need(i).c_str());
        else if (a == "-abi" || a == "--ab_initio" || a == "-go" || a == "--guess_adapter_only" ||
                 a == "-b" || a == "--barcode_dir")
            die("Error: " + a + " is not supported by this driver (see --help)");
        else { usage(); die("Error: unknown option " + a); }
    }
    if (opt.input.empty()) { usage(); die("Error: -i/--input is required"); }
    if (opt.threads < 1) die("Error: at least one thread required");
    if (opt.discard_database && opt.custom_adapters.empty())
        die("At least one adaptater is needed to make Porechop run");
    struct stat st;
    if (stat(opt.input.c_str(), &st) == 0 && S_ISDIR(st.st_mode))
        die("Error: directory input is not supported by this driver");
}

int main(int argc, char **argv) {
    parse_args(argc, argv);
    LOG = opt.output.empty() ? stderr : stdout;

    if (!opt.discard_database)
        for (auto &b : BUILTIN_ADAPTERS)
            ADAPTERS.push_back(make_set(b.name, b.has_start ? seq_of(b.start_name, b.start_seq) : Seq(),
                                        b.has_end ? seq_of(b.end_name, b.end_seq) : Seq()));
    if (!opt.custom_adapters.empty()) load_custom_adapters(opt.custom_adapters);

    Reader in(opt.input);
    int c = in.first_char();
    if (c == '>') in.fasta = true;
    else if (c != '@') die("\nError: " + opt.input + " could not be parsed - is it formatted correctly?");
    std::string read_type = in.fasta ? "fasta" : "fastq";

    // output_reads: format choice
    std::string fmt = opt.format, low = opt.output;
    for (auto &ch : low) ch = tolower((unsigned char)ch);
    if (fmt == "auto") {
        if (opt.output.empty()) fmt = read_type;
        else if (low.find(".fasta.gz") != std::string::npos) fmt = "fasta.gz";
        else if (low.find(".fastq.gz") != std::string::npos) fmt = "fastq.gz";
        else if (low.find(".fasta") != std::string::npos) fmt = "fasta";
        else if (low.find(".fastq") != std::string::npos) fmt = "fastq";
        else fmt = read_type;
    }
    bool gz_out = false;
    if (fmt.size() > 3 && fmt.compare(fmt.size() - 3, 3, ".gz") == 0) {
        fmt.resize(fmt.size() - 3);
        gz_out = !opt.output.empty();
    }
    out_fasta = fmt == "fasta";

    pool_start(opt.threads);

    if (opt.verbosity > 0) { fprintf(LOG, "\nLoading reads\n%s\n", opt.input.c_str()); fflush(LOG); }

    // The first --check_reads reads decide which adapter sets are present.
    std::vector<Read> batch;
    for (long i = 0; i < opt.check_reads; ++i) {
        batch.emplace_back();
        if (!in.next(batch.back())) { batch.pop_back(); break; }
    }
    std::vector<AdapterSet> search;
    for (auto &a : ADAPTERS) if (a.name.find("(full sequence)") == std::string::npos) search.push_back(a);
    matching_sets = find_matching_adapter_sets(batch, search);
    fix_up_1d2_sets(matching_sets);
    display_adapter_set_results(search);
    add_full_barcode_adapter_sets(matching_sets);
    if (opt.verbosity > 0) fprintf(LOG, "\n\n");

    for (auto &m : matching_sets) {
        if (m.start.has) middle_adapters.push_back({m.start.name, m.start.seq});
        if (m.end.has && (!m.start.has || m.end.seq != m.start.seq)) middle_adapters.push_back({m.end.name, m.end.seq});
        if (m.start.has) start_sequence_names.insert(m.start.name);
        if (m.end.has) end_sequence_names.insert(m.end.name);
    }
    setup_middle_filter();
    if (opt.verbosity > 0 && !matching_sets.empty()) {
        bold("Trimming adapters from read ends");
        size_t w = 0;
        for (auto &m : matching_sets) w = std::max({w, m.start.has ? m.start.name.size() : 0, m.end.has ? m.end.name.size() : 0});
        for (auto &m : matching_sets) {
            if (m.start.has) fprintf(LOG, "  %s: %s\n", rjust(m.start.name, w).c_str(), m.start.seq.c_str());
            if (m.end.has) fprintf(LOG, "  %s: %s\n", rjust(m.end.name, w).c_str(), m.end.seq.c_str());
        }
        fprintf(LOG, "\n");
        fflush(LOG);
    }

    FILE *out = stdout; gzFile gout = NULL;
    if (gz_out) {
        gout = gzopen(opt.output.c_str(), "wb6");
        if (!gout) die("Error: cannot write " + opt.output);
    } else if (!opt.output.empty()) {
        out = fopen(opt.output.c_str(), "w");
        if (!out) die("Error: cannot write " + opt.output);
    }

    long nreads = 0, start_count = 0, start_total = 0, end_count = 0, end_total = 0, middle_count = 0;
    const long BATCH_READS = 4000, BATCH_BASES = 40000000;
    while (!batch.empty()) {
        pool_submit(batch.size(), [&](size_t i, int) { process_read(batch[i]); });
        // read the next batch while this one is processed
        std::vector<Read> nb;
        long bases = 0;
        while ((long)nb.size() < BATCH_READS && bases < BATCH_BASES) {
            nb.emplace_back();
            if (!in.next(nb.back())) { nb.pop_back(); break; }
            bases += nb.back().seq.size();
        }
        pool_wait();
        for (auto &r : batch) {
            ++nreads;
            if (r.start_trim) { ++start_count; start_total += r.start_trim; }
            if (r.end_trim) { ++end_count; end_total += r.end_trim; }
            if (r.middle) ++middle_count;
            if (r.out.empty()) continue;
            if (gout) { if (gzwrite(gout, r.out.data(), (unsigned)r.out.size()) != (int)r.out.size()) die("Error: write failed"); }
            else if (fwrite(r.out.data(), 1, r.out.size(), out) != r.out.size()) die("Error: write failed");
        }
        batch.swap(nb);
    }
    pool_stop();
    if (gout) { if (gzclose(gout) != Z_OK) die("Error: write failed"); }
    else if (out != stdout) { if (fclose(out)) die("Error: write failed"); }
    else fflush(stdout);

    if (opt.verbosity > 0) {
        std::string n = int_to_str(nreads);
        fprintf(LOG, "%s reads loaded\n\n", n.c_str());
        if (!matching_sets.empty()) {
            fprintf(LOG, "%s / %s reads had adapters trimmed from their start (%s bp removed)\n",
                    rjust(int_to_str(start_count), n.size()).c_str(), n.c_str(), int_to_str(start_total).c_str());
            fprintf(LOG, "%s / %s reads had adapters trimmed from their end (%s bp removed)\n",
                    rjust(int_to_str(end_count), n.size()).c_str(), n.c_str(), int_to_str(end_total).c_str());
            if (!opt.no_split)
                fprintf(LOG, "%s / %s reads were %s based on middle adapters\n", int_to_str(middle_count).c_str(),
                        n.c_str(), opt.discard_middle ? "discarded" : "split");
        } else {
            fprintf(LOG, "No adapters found - output reads are unchanged from input reads\n");
        }
        if (!opt.output.empty()) {
            char *abs = realpath(opt.output.c_str(), NULL);
            fprintf(LOG, "\nSaved result to %s\n", abs ? abs : opt.output.c_str());
            free(abs);
        }
    }
    return 0;
}
