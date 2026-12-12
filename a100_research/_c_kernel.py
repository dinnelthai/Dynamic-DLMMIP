from __future__ import annotations; from collections import OrderedDict; import ctypes as ct; import hashlib; import math; import os; from pathlib import Path; import subprocess
import tempfile; import threading; from typing import Any, Callable; import numpy as np
_C_SRC = r"""#include <math.h>
#include <stdint.h>
#include <string.h>
#define EPS 1e-9
#define MAX_BINS 64
#define LUT_HALF 16384
#define CAP_SCALE 1000000000ULL
static const unsigned __int128 POW10_U128[19] = { 1ULL, 10ULL, 100ULL, 1000ULL, 10000ULL, 100000ULL, 1000000ULL,
10000000ULL, 100000000ULL, 1000000000ULL, 10000000000ULL, 100000000000ULL, 1000000000000ULL, 10000000000000ULL,
100000000000000ULL, 1000000000000000ULL, 10000000000000000ULL, 100000000000000000ULL, 1000000000000000000ULL
};
static inline int js_round(double x) { return (int)floor(x + 0.5); }
static inline double fast_price(double anchor, double step_bps, const double *lut, int bid) {
  if (bid >= -LUT_HALF && bid <= LUT_HALF) {
    double p = lut[bid + LUT_HALF];
    if (p > 0.0 && isfinite(p)) return p;
  }
  double p = anchor * pow(1.0 + step_bps / 10000.0, (double)bid);
  return (isfinite(p) && p > 0.0) ? p : NAN;
}
static inline int calc_bin_id_safe(double anchor, double step_bps, double p, int *out_mid) {
  if (!isfinite(anchor) || anchor <= 0.0 || !isfinite(p) || p <= 0.0 || !isfinite(step_bps) || step_bps <= 0.0) return -405;
  double ls = log(1.0 + step_bps / 10000.0);
  if (!isfinite(ls) || ls <= 0.0) return -405;
  double ratio = p / anchor;
  double log_ratio = (isfinite(ratio) && ratio >= 1e-290 && ratio <= 1e290) ? log(ratio) : (log(p) - log(anchor));
  double raw_id = log_ratio / ls;
  if (!isfinite(raw_id)) return -405;
  double rounded = floor(raw_id + 0.5);
  if (!isfinite(rounded) || rounded < -2000000000.0 || rounded > 2000000000.0) return -405;
  *out_mid = (int)rounded;
  return 0;
}
static inline int scaled_float_u64(double v, int decimals, uint64_t *out) {
  if (!isfinite(v) || v < 0.0 || decimals < 0 || decimals > 18) return -1;
  if (v == 0.0) { *out = 0; return 0; }
  int exp2 = 0; double frac = frexp(v, &exp2); uint64_t mant = (uint64_t)ldexp(frac, 53);
  unsigned __int128 num = (unsigned __int128)mant * POW10_U128[decimals];
  int shift = 53 - exp2; unsigned __int128 q;
  if (shift <= 0) {
    int lsh = -shift;
    if (lsh >= 12 || num > ((unsigned __int128)UINT64_MAX >> lsh)) return -2;
    q = num << lsh;
  } else if (shift >= 128) {
    q = 0;
  } else {
    q = num >> shift;
  }
  if (q > (unsigned __int128)UINT64_MAX) return -2;
  *out = (uint64_t)q; return 0;
}
static inline int u64_bit_len(uint64_t x) {
  int b = 0;
  while (x >= 65536ULL) { x >>= 16; b += 16; }
  while (x > 0ULL) { x >>= 1; b += 1; }
  return b;
}
static inline double exact_human(uint64_t raw_i, int decimals) {
  if (decimals < 0 || decimals > 18 || raw_i == 0) return 0.0;
  unsigned __int128 D = POW10_U128[decimals];
  int e = u64_bit_len(raw_i) - u64_bit_len((uint64_t)D);
  if (e >= 0) {
    if ((unsigned __int128)raw_i < (D << e)) e -= 1;
  } else {
    if (((unsigned __int128)raw_i << (-e)) < D) e -= 1;
  }
  int k = 52 - e;
  uint64_t q = 0;
  unsigned __int128 rem = 0, den = D;
  if (k < 0) {
    int s = -k;
    den = D << s;
    q = (uint64_t)((unsigned __int128)raw_i / den);
    rem = (unsigned __int128)raw_i % den;
  } else {
    unsigned __int128 q_acc = (unsigned __int128)raw_i / D;
    rem = (unsigned __int128)raw_i % D;
    if (k > 0) {
      int s1 = k > 64 ? 64 : k;
      rem <<= s1;
      q_acc = (q_acc << s1) + (rem / D);
      rem %= D;
      if (k > 64) {
        int s2 = k - 64;
        rem <<= s2;
        q_acc = (q_acc << s2) + (rem / D);
        rem %= D;
      }
    }
    q = (uint64_t)q_acc;
  }
  unsigned __int128 twice = rem << 1;
  if (twice > den || (twice == den && (q & 1ULL))) q += 1ULL;
  if (q == (1ULL << 53)) { q >>= 1; e += 1; }
  uint64_t bits = ((uint64_t)(e + 1023) << 52) | (q & ((1ULL << 52) - 1ULL));
  double v = 0.0;
  memcpy(&v, &bits, sizeof(v));
  uint64_t chk = 0;
  while (isfinite(v) && scaled_float_u64(v, decimals, &chk) == 0 && chk < raw_i) {
    v = nextafter(v, INFINITY);
  }
  return v;
}
static int snap_active_bin_int(
  double act_x, double act_y, uint64_t xr, uint64_t yr, int dx, int dy, double *out_x, double *out_y
) {
  if (dx < 0 || dx > 18 || dy < 0 || dy > 18) { *out_x = 0.0; *out_y = 0.0; return 510; }
  if (xr == 0 && yr == 0) { *out_x = 0.0; *out_y = 0.0; return 0; }
  if (xr == 0) {
    uint64_t dy_i = 0;
    double ay = (isfinite(act_y) && act_y > 0.0) ? act_y : 0.0;
    if (ay == 0.0 || scaled_float_u64(ay, dy, &dy_i) != 0 || dy_i == 0) { *out_x = 0.0; *out_y = 0.0; return 0; }
    double hy = exact_human(dy_i, dy); uint64_t ry = 0;
    if (scaled_float_u64(hy, dy, &ry) != 0 || ry == 0) { *out_x = 0.0; *out_y = 0.0; return 0; }
    *out_x = 0.0; *out_y = hy; return 0;
  }
  if (yr == 0) {
    uint64_t dx_i = 0;
    double ax = (isfinite(act_x) && act_x > 0.0) ? act_x : 0.0;
    if (ax == 0.0 || scaled_float_u64(ax, dx, &dx_i) != 0 || dx_i == 0) { *out_x = 0.0; *out_y = 0.0; return 0; }
    double hx = exact_human(dx_i, dx); uint64_t rx = 0;
    if (scaled_float_u64(hx, dx, &rx) != 0 || rx == 0) { *out_x = 0.0; *out_y = 0.0; return 0; }
    *out_x = hx; *out_y = 0.0; return 0;
  }
  double ax = (isfinite(act_x) && act_x > 0.0) ? act_x : 0.0;
  double ay = (isfinite(act_y) && act_y > 0.0) ? act_y : 0.0;
  uint64_t dx_lim = 0, dy_lim = 0;
  if (ax == 0.0 || ay == 0.0 || scaled_float_u64(ax, dx, &dx_lim) != 0 || scaled_float_u64(ay, dy, &dy_lim) != 0 || dx_lim == 0 || dy_lim == 0) {
    *out_x = 0.0; *out_y = 0.0; return 0;
  }
  unsigned __int128 lhs = (unsigned __int128)dx_lim * yr, rhs = (unsigned __int128)dy_lim * xr;
  uint64_t dx_i, dy_i;
  if (lhs <= rhs) {
    dx_i = dx_lim; unsigned __int128 q = (lhs + (xr / 2)) / xr; dy_i = q > dy_lim ? dy_lim : (uint64_t)q;
  } else {
    dy_i = dy_lim; unsigned __int128 q = (rhs + (yr / 2)) / yr; dx_i = q > dx_lim ? dx_lim : (uint64_t)q;
  }
  unsigned __int128 p1 = (unsigned __int128)dx_i * yr, p2 = (unsigned __int128)dy_i * xr;
  unsigned __int128 diff = p1 >= p2 ? (p1 - p2) : (p2 - p1);
  uint64_t tol = xr >= yr ? xr : yr;
  if (dx_i == 0 || dy_i == 0 || diff > tol) { *out_x = 0.0; *out_y = 0.0; return 0; }
  double hx = exact_human(dx_i, dx), hy = exact_human(dy_i, dy); uint64_t rx = 0, ry = 0;
  if (scaled_float_u64(hx, dx, &rx) != 0 || scaled_float_u64(hy, dy, &ry) != 0 || rx == 0 || ry == 0) { *out_x = 0.0; *out_y = 0.0; return 0; }
  unsigned __int128 rp1 = (unsigned __int128)rx * yr, rp2 = (unsigned __int128)ry * xr;
  unsigned __int128 rdiff = rp1 >= rp2 ? (rp1 - rp2) : (rp2 - rp1);
  if (rdiff > tol) { *out_x = 0.0; *out_y = 0.0; return 0; }
  *out_x = hx; *out_y = hy; return 0;
}
/* Exact floor((s * d) / x) for u128 s and u64 d, x > 0; returns 1 on u128 overflow */
static inline int mul_u128_u64_div_u64(unsigned __int128 s, uint64_t d, uint64_t x, unsigned __int128 *out) {
  if (d == 0) { *out = 0; return 0; }
  unsigned __int128 qs = s / x; uint64_t rs = (uint64_t)(s % x); unsigned __int128 rem_q = ((unsigned __int128)rs * d) / x;
  unsigned __int128 max_u128 = ~(unsigned __int128)0; if (qs > (max_u128 - rem_q) / d) return 1; *out = qs * d + rem_q; return 0;
}
typedef struct { int id; double x, y, liq; } BinRow;
static inline int principal_exceeds_deposit(unsigned __int128 sh, unsigned __int128 sr, uint64_t r, uint64_t dr) {
  if (r == 0) return 0;
  uint64_t rm1 = r - 1;
  unsigned __int128 l_lo = (unsigned __int128)(uint64_t)sh * rm1;
  unsigned __int128 l_hi = (unsigned __int128)(uint64_t)(sh >> 64) * rm1 + (l_lo >> 64);
  uint64_t l_lo64 = (uint64_t)l_lo;
  unsigned __int128 r_lo = (unsigned __int128)(uint64_t)sr * dr;
  unsigned __int128 r_hi = (unsigned __int128)(uint64_t)(sr >> 64) * dr + (r_lo >> 64);
  unsigned __int128 sum_lo = (unsigned __int128)(uint64_t)r_lo + (uint64_t)sr;
  uint64_t r_lo64 = (uint64_t)sum_lo;
  r_hi += (unsigned __int128)(uint64_t)(sr >> 64) + (sum_lo >> 64);
  return (l_hi > r_hi) || (l_hi == r_hi && l_lo64 >= r_lo64);
}
static int check_paper_alloc_c(
  const BinRow *bins, int nb, int aid, int dx_dec, int dy_dec,
  uint64_t avail_wx_lo, uint64_t avail_wx_hi, uint64_t avail_wy_lo, uint64_t avail_wy_hi,
  uint64_t res_raw, uint64_t cost_raw, uint64_t cap_raw,
  int raw_base_id, int raw_len, const uint64_t *raw_bins /* [raw_len, 5]: xr, yr, s_lo, s_hi, flags */
) {
  if (dx_dec < 0 || dx_dec > 18 || dy_dec < 0 || dy_dec > 18) return 510;
  if (nb == 0) return 201; if (nb > 256) return 501;
  unsigned __int128 avail_wx = ((unsigned __int128)avail_wx_hi << 64) | (unsigned __int128)avail_wx_lo;
  unsigned __int128 avail_wy = ((unsigned __int128)avail_wy_hi << 64) | (unsigned __int128)avail_wy_lo;
  unsigned __int128 tot_x = 0, tot_y = 0; int prev_id = -2147483647 - 1;
  unsigned __int128 max_u128 = ~(unsigned __int128)0;
  for (int i = 0; i < nb; i++) {
    int bid = bins[i].id; if (bid <= prev_id) return 502; prev_id = bid;
    int ridx = bid - raw_base_id; if (ridx < 0 || ridx >= raw_len) return 502;
    const uint64_t *rb = raw_bins + ridx * 5; uint64_t flags = rb[4];
    if (!(flags & 1ULL)) return 502; /* BIN_NOT_OBSERVED_OR_DUPLICATE */
    uint64_t dx_r = 0, dy_r = 0;
    int sx_rc = scaled_float_u64(bins[i].x, dx_dec, &dx_r); if (sx_rc != 0) return sx_rc == -2 ? 511 : 510;
    int sy_rc = scaled_float_u64(bins[i].y, dy_dec, &dy_r); if (sy_rc != 0) return sy_rc == -2 ? 511 : 510;
    if (dx_r == 0 && dy_r == 0) return 501; /* PAPER_SHARE_DUST_OR_RANGE */
    tot_x += dx_r; tot_y += dy_r;
    if (!(flags & 2ULL)) return 503; /* PAPER_SHARE_EMPTY_BIN_OR_DEPOSIT */
    if (!(flags & 4ULL)) return 504; /* PAPER_SHARE_ORDER_STATE */
    uint64_t xr = rb[0], yr = rb[1]; unsigned __int128 sr = ((unsigned __int128)rb[3] << 64) | (unsigned __int128)rb[2];
    if ((bid < aid && (xr > 0 || dx_r > 0)) || (bid > aid && (yr > 0 || dy_r > 0))) return 505;
    if ((xr == 0 && yr == 0) || (xr == 0 && dx_r != 0) || (yr == 0 && dy_r != 0)) return 506;
    unsigned __int128 sh = 0;
    if (xr == 0 || yr == 0) {
      if ((unsigned __int128)dx_r * yr != (unsigned __int128)dy_r * xr) return 506;
      if (xr > 0) { if (mul_u128_u64_div_u64(sr, dx_r, xr, &sh)) return 507; }
      else { if (mul_u128_u64_div_u64(sr, dy_r, yr, &sh)) return 507; }
    } else {
      if (dx_r == 0 || dy_r == 0) return 506;
      unsigned __int128 p1 = (unsigned __int128)dx_r * yr, p2 = (unsigned __int128)dy_r * xr;
      unsigned __int128 diff = p1 >= p2 ? (p1 - p2) : (p2 - p1);
      if (diff > (xr >= yr ? xr : yr)) return 506;
      unsigned __int128 sh1 = 0, sh2 = 0;
      int ov1 = mul_u128_u64_div_u64(sr, dx_r, xr, &sh1); int ov2 = mul_u128_u64_div_u64(sr, dy_r, yr, &sh2);
      if (ov1 && ov2) return 507;
      if (ov1) sh = sh2; else if (ov2) sh = sh1; else sh = sh1 < sh2 ? sh1 : sh2;
    }
    if (sh == 0 || sh > sr / 10 || sh > max_u128 - sr) return 507; /* PAPER_SHARE_LIMIT_OR_DUST */
    unsigned __int128 s_tot = sr + sh;
    if (cap_raw == 0) return 508;
    unsigned __int128 max_sh_cap = (s_tot / CAP_SCALE) * cap_raw + ((s_tot % CAP_SCALE) * cap_raw) / CAP_SCALE;
    if (sh > max_sh_cap) return 508; /* PAPER_SHARE_CONFIGURED_LIMIT */
    if (principal_exceeds_deposit(sh, sr, xr, dx_r) || principal_exceeds_deposit(sh, sr, yr, dy_r)) return 512;
  }
  if (tot_x > avail_wx || (tot_y + (unsigned __int128)res_raw + (unsigned __int128)cost_raw) > avail_wy) return 509;
  return 0;
}
static int plan_bins_c(
  double anchor, double step_bps, const double *lut, double p, double bid_amt, double ask_amt, int width, double active, const double *wb, const double *wa,
  int has_abr, double abr, int act_allowed, int has_araw, uint64_t xr, uint64_t yr, int dx, int dy, BinRow *out
) {
  int mid = 0;
  if (calc_bin_id_safe(anchor, step_bps, p, &mid) != 0) return -405;
  double p_mid = fast_price(anchor, step_bps, lut, mid);
  if (!isfinite(p_mid) || p_mid <= 0.0) return -405;
  double act_x = ask_amt * active, act_y = bid_amt * active;
  if (!act_allowed || active <= 0.0) { act_x = 0.0; act_y = 0.0; }
  else if (has_abr && abr >= 0.0 && abr <= 1.0) {
    double tv = active * (ask_amt * p_mid + bid_amt);
    if (abr <= EPS) { act_y = 0.0; double cand = tv / p_mid; act_x = ask_amt < cand ? ask_amt : cand; }
    else if (abr >= 1.0 - EPS) { act_x = 0.0; act_y = bid_amt < tv ? bid_amt : tv; }
    else { double c1 = bid_amt / abr, c2 = (ask_amt * p_mid) / (1.0 - abr); double mv = tv < c1 ? tv : c1; if (c2 < mv) mv = c2; act_y = mv * abr; act_x = (mv * (1.0 - abr)) / p_mid; }
  }
  if (active > 0.0 && act_allowed && has_araw && (act_x > 0.0 || act_y > 0.0)) {
    int s_rc = snap_active_bin_int(act_x, act_y, xr, yr, dx, dy, &act_x, &act_y);
    if (s_rc != 0) return -s_rc;
  }
  double rem_b = bid_amt > act_y ? (bid_amt - act_y) : 0.0; double rem_a = ask_amt > act_x ? (ask_amt - act_x) : 0.0; int nb = 0;
  if (rem_b > EPS) {
    for (int i = width - 1; i >= 0; i--) { double yv = rem_b * wb[i]; if (yv > EPS) { out[nb].id = mid - 1 - i; out[nb].x = 0.0; out[nb].y = yv; out[nb].liq = yv; nb++; } }
  }
  double act_liq = act_x * p_mid + act_y; if (act_liq > EPS) { out[nb].id = mid; out[nb].x = act_x; out[nb].y = act_y; out[nb].liq = act_liq; nb++; }
  if (rem_a > EPS) {
    double ax[32], pxs[32], axs = 0.0;
    for (int i = 0; i < width; i++) {
      pxs[i] = fast_price(anchor, step_bps, lut, mid + 1 + i);
      if (!isfinite(pxs[i]) || pxs[i] <= 0.0) return -405;
      ax[i] = wa[i] / pxs[i]; axs += ax[i];
    }
    if (axs > 0.0) {
      double sc = rem_a / axs;
      for (int i = 0; i < width; i++) { double xv = ax[i] * sc, liq = xv * pxs[i]; if (liq > EPS) { out[nb].id = mid + 1 + i; out[nb].x = xv; out[nb].y = 0.0; out[nb].liq = liq; nb++; } }
    }
  }
  return nb;
}
static int cap_bins_c(
  BinRow *bins, int nb, int pool_base_id, int pool_len, const double *pool_ext, const uint8_t *pool_blocked, int use_blocked,
  double anchor, double step_bps, const double *lut, double max_bin_share, int mid, int has_araw, uint64_t xr, uint64_t yr, int dx, int dy
) {
  if (nb <= 0 || pool_len <= 0) return nb;
  double mr = max_bin_share < 0.10 ? max_bin_share : 0.10; double denom = (1.0 - mr) > EPS ? (1.0 - mr) : EPS;
  double cf = (mr / denom); if (cf > 0.10) cf = 0.10; cf *= 0.90; BinRow kept[MAX_BINS]; double kept_caps[MAX_BINS]; int nk = 0;
  double ex_x = 0.0, ex_y = 0.0;
  for (int i = 0; i < nb; i++) {
    int bid = bins[i].id, pidx = bid - pool_base_id;
    double ext = (pidx >= 0 && pidx < pool_len && (!use_blocked || !pool_blocked[pidx])) ? pool_ext[pidx] : 0.0;
    double cv = (ext > EPS && isfinite(ext)) ? (ext * cf) : 0.0; double bx = bins[i].x, by = bins[i].y, bliq = bins[i].liq;
    if (cv <= EPS) { ex_x += bx; ex_y += by; continue; }
    if (bliq > cv) {
      double sc = cv / bliq, nx = bx * sc, ny = by * sc;
      if (bid == mid && has_araw) {
        int s_rc = snap_active_bin_int(nx, ny, xr, yr, dx, dy, &nx, &ny);
        if (s_rc != 0) return -s_rc;
      }
      if (bx > nx) ex_x += bx - nx; if (by > ny) ex_y += by - ny;
      double bp = fast_price(anchor, step_bps, lut, bid);
      if (!isfinite(bp) || bp <= 0.0) return -405;
      bliq = nx * bp + ny;
      if (bliq > EPS) { kept[nk].id = bid; kept[nk].x = nx; kept[nk].y = ny; kept[nk].liq = bliq; kept_caps[nk] = cv; nk++; }
    } else if (bliq > EPS) { kept[nk] = bins[i]; kept_caps[nk] = cv; nk++; }
  }
  if (ex_y > EPS) {
    double rem = ex_y;
    for (int iter = 0; iter < 3 && rem > EPS; iter++) {
      int t_idx[MAX_BINS], nt = 0; double hs[MAX_BINS], th = 0.0;
      for (int i = 0; i < nk; i++) { double h = kept_caps[i] - kept[i].liq; if (kept[i].id < mid && h > EPS) { t_idx[nt] = i; hs[nt] = h; th += h; nt++; } }
      if (nt == 0 || th <= EPS) break;
      double used = 0.0;
      for (int j = 0; j < nt; j++) { double ay = rem * (hs[j] / th); if (hs[j] < ay) ay = hs[j]; if (ay > EPS) { int ki = t_idx[j]; kept[ki].y += ay; kept[ki].liq += ay; used += ay; } }
      rem -= used;
    }
  }
  if (ex_x > EPS) {
    double rem = ex_x;
    for (int iter = 0; iter < 3 && rem > EPS; iter++) {
      int t_idx[MAX_BINS], nt = 0; double hs[MAX_BINS], pxs[MAX_BINS], th = 0.0;
      for (int i = 0; i < nk; i++) {
        double h_liq = kept_caps[i] - kept[i].liq;
        if (kept[i].id > mid && h_liq > EPS) {
          double bp = fast_price(anchor, step_bps, lut, kept[i].id);
          if (!isfinite(bp) || bp <= 0.0) return -405;
          double h = h_liq / bp; t_idx[nt] = i; hs[nt] = h; pxs[nt] = bp; th += h; nt++;
        }
      }
      if (nt == 0 || th <= EPS) break;
      double used = 0.0;
      for (int j = 0; j < nt; j++) { double ax = rem * (hs[j] / th); if (hs[j] < ax) ax = hs[j]; if (ax > EPS) { int ki = t_idx[j]; kept[ki].x += ax; kept[ki].liq = kept[ki].x * pxs[j] + kept[ki].y; used += ax; } }
      rem -= used;
    }
  }
  int out_n = 0; for (int i = 0; i < nk; i++) if (kept[i].liq > EPS) bins[out_n++] = kept[i];
  return out_n;
}
typedef struct { double bid, post_x, post_y, worst_ratio, stress_loss, stressed_val, tot_x, tot_y, nav_v, headroom; int exit_ok, viol_mask, numeric_invalid; } RiskRes;
static RiskRes calc_risk_c(
  double wx, double wy, double pfx, double pfy, const BinRow *bins, int nb, double init_nav, double ext_flows,
  double anchor, double step_bps, const double *lut, double stress_drop, double min_sol_res, double max_inv_tok, double max_inv_rat, double max_loss_sol,
  double p, int ref_valid, int has_depth, double depth
) {
  RiskRes r; int num_bad = (!isfinite(p) || p <= 0.0) ? 1 : 0;
  double sp = p * (1.0 - stress_drop), bx = 0.0, by = 0.0, add_x = 0.0, st_sub = 0.0;
  for (int i = 0; i < nb; i++) {
    bx += bins[i].x; double iy = bins[i].y; by += iy;
    if (iy > 0.0) {
      double bp = fast_price(anchor, step_bps, lut, bins[i].id);
      if (!isfinite(bp) || bp <= 0.0) { num_bad = 1; continue; }
      add_x += iy / bp;
      if (sp < bp) st_sub += iy * (1.0 - sp / bp);
    }
  }
  double tot_x = wx + pfx + bx, tot_y = wy + pfy + by; double v = tot_x * p + tot_y, post_x = tot_x + add_x, post_y = tot_y - by;
  double st_val = tot_x * sp + tot_y - st_sub; double l1 = v - st_val, l2 = init_nav + ext_flows - st_val; double loss = 0.0;
  if (l1 > loss) loss = l1; if (l2 > loss) loss = l2;
  double denom = post_x * p + post_y, wr = denom > EPS ? (post_x * p / denom) : 0.0;
  int ex_ok = (isfinite(p) && p > 0.0 && has_depth && isfinite(depth) && depth >= 0.0 && tot_x >= 0.0 && tot_y >= 0.0 && post_x >= 0.0 && isfinite(tot_x * p) && isfinite(post_x * p));
  double headroom = ex_ok ? (depth - post_x * p) : 0.0;
  if (!isfinite(v) || !isfinite(post_x) || !isfinite(post_y) || !isfinite(st_val) || !isfinite(loss) || !isfinite(wr) || !isfinite(headroom)) num_bad = 1;
  int vm = 0; if (ref_valid && (!ex_ok || headroom < -EPS)) vm |= 1; if (wy < min_sol_res - EPS) vm |= 2; if (post_x > max_inv_tok + EPS) vm |= 4;
  if (wr > max_inv_rat + EPS) vm |= 8; if (loss > max_loss_sol + EPS) vm |= 16;
  r.bid = by; r.post_x = post_x; r.post_y = post_y; r.worst_ratio = wr; r.stress_loss = loss;
  r.stressed_val = st_val; r.tot_x = tot_x; r.tot_y = tot_y; r.nav_v = v; r.headroom = headroom; r.exit_ok = ex_ok; r.viol_mask = vm; r.numeric_invalid = num_bad;
  return r;
}
static double bid_cap_c(
  double wy, const RiskRes *r, double p, int ref_valid, double anchor, double step_bps, const double *lut,
  double stress_drop, double min_sol_res, double max_inv_tok, double max_inv_rat, double max_loss_sol, const BinRow *ubins, int nub
) {
  if (r->numeric_invalid || r->viol_mask != 0 || !(r->nav_v > EPS)) return 0.0;
  double sp = p * (1.0 - stress_drop), qty = 0.0, st = 0.0;
  for (int i = 0; i < nub; i++) {
    double uy = ubins[i].y;
    if (uy > 0.0) {
      double up = fast_price(anchor, step_bps, lut, ubins[i].id);
      if (!isfinite(up) || up <= 0.0) return 0.0;
      qty += uy / up;
      if (sp < up) st += uy * (1.0 - sp / up);
    }
  }
  if (qty <= 0.0) { double c0 = wy - min_sol_res; return c0 > 0.0 ? c0 : 0.0; }
  double r_slope = (1.0 - max_inv_rat) * qty * p + max_inv_rat; double cap = wy - min_sol_res; double c_tok = (max_inv_tok - r->post_x) / qty;
  if (c_tok < cap) cap = c_tok; double c_rat = (max_inv_rat * (r->post_x * p + r->post_y) - r->post_x * p) / r_slope; if (c_rat < cap) cap = c_rat;
  if (r->exit_ok) { double c_ex = r->headroom / (qty * p); if (c_ex < cap) cap = c_ex; }
  else if (ref_valid) return 0.0;
  if (st > 0.0) { double c_st = (max_loss_sol - r->stress_loss) / st; if (c_st < cap) cap = c_st; }
  return (isfinite(cap) && cap > 0.0) ? cap : 0.0;
}
static int apply_candidate_c(
  int atype, double reduce_frac, int width, double bid_frac, double ask_frac, double active, const double *wb, const double *wa,
  double *wx, double *wy, double *pfx, double *pfy, double *cost, double turnover, double *reb_turnover, int *rebalances, double last_act_t,
  double init_nav, double ext_flows, BinRow *bins, int *nb_ptr, double t, double p, int ref_valid, int has_depth, double depth, int is_paper,
  int has_abr, double abr, int act_allowed, int has_araw, uint64_t xr, uint64_t yr, int dx, int dy,
  int has_pool_bins, int pool_base_id, int pool_len, const double *pool_ext, const uint8_t *pool_blocked, int use_blocked,
  const double *cfg, const double *lut
) {
  int nb = *nb_ptr; if (atype == 0) return 0;
  if (atype == 4) { if (nb == 0) return 101; if (t - last_act_t < cfg[9]) return 102; if (!(*rebalances < (int)cfg[10] && (*reb_turnover + turnover) < cfg[11])) return 103; }
  if (!ref_valid && (atype == 3 || atype == 4)) return 104;
  if (!isfinite(p) || p <= 0.0) return 405;
  if (*wy + EPS < cfg[8]) return 105;
  *wy = (*wy - cfg[8]) > 0.0 ? (*wy - cfg[8]) : 0.0; *cost += cfg[8];
  if (atype == 1 || atype == 2) {
    double frac = (atype == 1) ? reduce_frac : 1.0, keep = 1.0 - frac; int out_n = 0;
    for (int i = 0; i < nb; i++) { *wx += bins[i].x * frac; *wy += bins[i].y * frac; bins[i].x *= keep; bins[i].y *= keep; bins[i].liq *= keep; if (bins[i].liq > EPS) bins[out_n++] = bins[i]; }
    *nb_ptr = out_n; if (atype == 2) { *wx += *pfx; *wy += *pfy; *pfx = 0.0; *pfy = 0.0; }
    return 0;
  }
  if (atype == 3 && nb > 0) return 106;
  if (atype == 4) {
    double tv = 0.0; for (int i = 0; i < nb; i++) { tv += bins[i].x * p + bins[i].y; *wx += bins[i].x; *wy += bins[i].y; }
    *reb_turnover += tv; nb = 0; *wx += *pfx; *wy += *pfy; *pfx = 0.0; *pfy = 0.0; (*rebalances)++;
  }
  double wy_avail = (*wy - cfg[4]) > 0.0 ? (*wy - cfg[4]) : 0.0, bid_amt = 0.0;
  if (bid_frac > 0.0 && wy_avail > EPS) {
    RiskRes pre_r = calc_risk_c(*wx, *wy, *pfx, *pfy, bins, nb, init_nav, ext_flows, cfg[0], cfg[1], lut, cfg[6], cfg[4], cfg[3], cfg[2], cfg[5], p, ref_valid, has_depth, depth);
    if (pre_r.numeric_invalid) return 405;
    BinRow ubins[MAX_BINS]; int nub = plan_bins_c(cfg[0], cfg[1], lut, p, 1.0, 0.0, width, active, wb, wa, has_abr, abr, act_allowed, has_araw, xr, yr, dx, dy, ubins);
    if (nub < 0) return -nub;
    double cap = bid_cap_c(*wy, &pre_r, p, ref_valid, cfg[0], cfg[1], lut, cfg[6], cfg[4], cfg[3], cfg[2], cfg[5], ubins, nub);
    double bc = bid_frac * cap; bid_amt = bc < wy_avail ? bc : wy_avail;
  }
  double ask_amt = (*wx) * ask_frac; BinRow dbins[MAX_BINS];
  int nd = plan_bins_c(cfg[0], cfg[1], lut, p, bid_amt, ask_amt, width, active, wb, wa, has_abr, abr, act_allowed, has_araw, xr, yr, dx, dy, dbins);
  if (nd < 0) return -nd;
  if (is_paper && has_pool_bins) {
    int mid = 0;
    if (calc_bin_id_safe(cfg[0], cfg[1], p, &mid) != 0) return 405;
    nd = cap_bins_c(dbins, nd, pool_base_id, pool_len, pool_ext, pool_blocked, use_blocked, cfg[0], cfg[1], lut, cfg[7], mid, has_araw, xr, yr, dx, dy);
    if (nd < 0) return -nd;
  }
  double sy = 0.0, sx = 0.0; for (int i = 0; i < nd; i++) { sy += dbins[i].y; sx += dbins[i].x; bins[i] = dbins[i]; }
  *wx -= sx; *wy -= sy; *nb_ptr = nd; if (atype == 4) *reb_turnover += sy + sx * p;
  return 0;
}
void eval_t0_batch(
  int K, const int32_t *atypes, const double *plan_params, const double *wb_all, const double *wa_all, const double *s_scalars,
  int n_sbins, const int32_t *sb_ids, const double *sb_xy_liq, const double *m0_params, uint64_t araw_xr, uint64_t araw_yr, int araw_dx, int araw_dy,
  int has_pool_bins, int pool_base_id, int pool_len, const double *pool_ext, const uint8_t *pool_blocked,
  int vol_bad, int cov_bad, int admitted_0, int tox_b0, int tox_a0, int use_c_alloc_check, int aid, int dx_dec, int dy_dec,
  const uint64_t *alloc_u64_params, /* [7]: avail_wx_lo, avail_wx_hi, avail_wy_lo, avail_wy_hi, res_raw, cost_raw, cap_raw */
  int raw_base_id, int raw_len, const uint64_t *raw_bins, const double *cfg, const double *lut,
  int32_t *out_err, double *out_risk, double *out_st0, int32_t *out_nbins, double *out_bins
) {
  double t0 = m0_params[0], p0 = m0_params[1], depth = m0_params[4], abr = m0_params[7];
  int ref_valid = (int)m0_params[2], has_depth = (int)m0_params[3], is_paper = (int)m0_params[5];
  int has_abr = (int)m0_params[6], act_allowed = (int)m0_params[8], has_araw = (int)m0_params[9];
  for (int k = 0; k < K; k++) {
    int atype = atypes[k];
    if (!isfinite(p0) || p0 <= 0.0) { out_err[k] = 405; continue; }
    const double *pp = plan_params + k * 5; double wx = s_scalars[0], wy = s_scalars[1], pfx = s_scalars[2], pfy = s_scalars[3];
    double efx = s_scalars[4], efy = s_scalars[5], cost = s_scalars[6]; double turnover = s_scalars[7], reb_turn = s_scalars[8];
    int rebalances = (int)s_scalars[9]; double last_act_t = s_scalars[10], init_nav = s_scalars[11], ext_flows = s_scalars[12];
    BinRow bins[MAX_BINS]; int nb = n_sbins;
    for (int i = 0; i < n_sbins; i++) { bins[i].id = sb_ids[i]; bins[i].x = sb_xy_liq[i * 3]; bins[i].y = sb_xy_liq[i * 3 + 1]; bins[i].liq = sb_xy_liq[i * 3 + 2]; }
    int rc = apply_candidate_c(
      atype, pp[0], (int)pp[1], pp[2], pp[3], pp[4], wb_all + k * 16, wa_all + k * 16, &wx, &wy, &pfx, &pfy, &cost, turnover, &reb_turn, &rebalances, last_act_t,
      init_nav, ext_flows, bins, &nb, t0, p0, ref_valid, has_depth, depth, is_paper, has_abr, abr, act_allowed, has_araw, araw_xr, araw_yr, araw_dx, araw_dy,
      has_pool_bins, pool_base_id, pool_len, pool_ext, pool_blocked, 1, cfg, lut
    );
    if (rc != 0) { out_err[k] = rc; continue; }
    RiskRes rr = calc_risk_c(wx, wy, pfx, pfy, bins, nb, init_nav, ext_flows, cfg[0], cfg[1], lut, cfg[6], cfg[4], cfg[3], cfg[2], cfg[5], p0, ref_valid, has_depth, depth);
    if (rr.numeric_invalid) { out_err[k] = 405; continue; }
    if (atype == 3 || atype == 4) {
      if (nb == 0) { out_err[k] = 201; continue; }
      if (vol_bad) { out_err[k] = 202; continue; }
      if (cov_bad) { out_err[k] = 203; continue; }
      if (turnover + reb_turn > cfg[11] || rebalances > (int)cfg[10]) { out_err[k] = 103; continue; }
      if (!admitted_0) { out_err[k] = 204; continue; }
      if (tox_b0) { double sy = 0.0; for (int i = 0; i < nb; i++) sy += bins[i].y; if (sy > EPS) { out_err[k] = 205; continue; } }
      if (tox_a0) { double sx = 0.0; for (int i = 0; i < nb; i++) sx += bins[i].x; if (sx > EPS) { out_err[k] = 206; continue; } }
    }
    if (rr.viol_mask != 0) { out_err[k] = 300 + rr.viol_mask; continue; }
    if (use_c_alloc_check && (atype == 3 || atype == 4)) {
      int ac = check_paper_alloc_c(
        bins, nb, aid, dx_dec, dy_dec,
        alloc_u64_params[0], alloc_u64_params[1], alloc_u64_params[2], alloc_u64_params[3],
        alloc_u64_params[4], alloc_u64_params[5], alloc_u64_params[6],
        raw_base_id, raw_len, raw_bins
      );
      if (ac != 0) { out_err[k] = ac; continue; }
    }
    out_err[k] = 0; double *rk = out_risk + k * 10;
    rk[0] = rr.bid; rk[1] = rr.post_x; rk[2] = rr.post_y; rk[3] = rr.worst_ratio;
    rk[4] = rr.stress_loss; rk[5] = rr.stressed_val; rk[6] = rr.tot_x; rk[7] = rr.tot_y; rk[8] = rr.headroom; rk[9] = (double)rr.exit_ok;
    double *sk = out_st0 + k * 11; sk[0] = wx; sk[1] = wy; sk[2] = pfx; sk[3] = pfy; sk[4] = efx; sk[5] = efy;
    sk[6] = cost; sk[7] = ext_flows; sk[8] = turnover; sk[9] = reb_turn; sk[10] = (double)rebalances; out_nbins[k] = nb;
    double *bk = out_bins + k * MAX_BINS * 4;
    for (int i = 0; i < nb; i++) { bk[i * 4] = (double)bins[i].id; bk[i * 4 + 1] = bins[i].x; bk[i * 4 + 2] = bins[i].y; bk[i * 4 + 3] = bins[i].liq; }
  }
}
static double cvar_5(const double *losses, const double *norm_w, int S, double beta) {
  int ord[16]; for (int i = 0; i < S; i++) ord[i] = i;
  for (int i = 0; i < S - 1; i++) { for (int j = i + 1; j < S; j++) { if (losses[ord[j]] > losses[ord[i]]) { int tmp = ord[i]; ord[i] = ord[j]; ord[j] = tmp; } } }
  double tail = 1.0 - beta, rem = tail, acc = 0.0;
  for (int i = 0; i < S; i++) { if (rem <= EPS) break; double lv = losses[ord[i]], wv = norm_w[ord[i]]; double take = wv < rem ? wv : rem; acc += lv * take; rem -= take; }
  return acc / tail;
}
static int run_ops_c(
  const double *ops, int n_ops, int start_idx, double wx, double wy, double pfx, double pfy, double efx, double efy, const BinRow *bins_src, int nb,
  double cur_px, int cur_valid, double cur_t, double cur_exp, double max_ref_age, double max_share_eps, double hold_x, double hold_y,
  double *min_nav_p, double *peak_nav_p, double *max_ash_p, double *end_p_out, double *end_x_out, double *end_y_out, double *efx_out, double *efy_out
) {
  if (!isfinite(cur_px) || cur_px <= 0.0) return 405;
  double min_nav = *min_nav_p, peak_nav = *peak_nav_p, max_ash = *max_ash_p;
  double bx[MAX_BINS], by[MAX_BINS], bliq[MAX_BINS], sum_bx = 0.0, sum_by = 0.0; int bids[MAX_BINS], min_id = 2147483647, max_id = -2147483647;
  for (int i = 0; i < nb; i++) {
    bids[i] = bins_src[i].id; bx[i] = bins_src[i].x; by[i] = bins_src[i].y; bliq[i] = bins_src[i].liq;
    sum_bx += bx[i]; sum_by += by[i]; if (bids[i] < min_id) min_id = bids[i]; if (bids[i] > max_id) max_id = bids[i];
  }
  for (int idx = start_idx; idx < n_ops; idx++) {
    const double *op = ops + idx * 10;
    if ((int)op[0] == 0) {
      cur_t = op[1]; cur_px = op[2]; cur_valid = (int)op[3]; cur_exp = op[4];
      if (!isfinite(cur_px) || cur_px <= 0.0) return 405;
      if (!(cur_valid && cur_t <= cur_exp)) return 401;
    } else {
      double t_ev = op[1], b_px = op[3], q = op[4], ext = op[5], fx = op[6], fy = op[7]; int bid = (int)op[2], is_buy = (int)op[8], churn = (int)op[9];
      if (nb > 0 && bid >= min_id && bid <= max_id) {
        int k = -1; for (int i = 0; i < nb; i++) if (bids[i] == bid) { k = i; break; }
        if (k >= 0 && bliq[k] >= EPS && q != 0.0) {
          if (!isfinite(b_px) || b_px <= 0.0) return 405;
          double sh = bliq[k] / (ext + bliq[k]); if (sh > max_share_eps) return 403;
          double req = q * sh, av = is_buy ? (by[k] / b_px) : bx[k]; double amt = req < av ? req : av;
          if (amt >= EPS) {
            double d = is_buy ? amt : -amt; double rat = (churn && req > amt) ? (req / q) : (amt / q);
            double dfx = fx * rat, dfy = fy * rat, ox = bx[k], oy = by[k];
            double nx = (ox + d) > 0.0 ? (ox + d) : 0.0; double ny = (oy - d * b_px) > 0.0 ? (oy - d * b_px) : 0.0;
            bx[k] = nx; by[k] = ny; sum_bx += nx - ox; sum_by += ny - oy; pfx += dfx; pfy += dfy; efx += dfx; efy += dfy;
          }
        }
      }
      if (!(cur_valid && cur_t <= t_ev && t_ev <= cur_exp && (t_ev - cur_t) <= max_ref_age)) return 401;
    }
    double v = (wx + pfx + sum_bx) * cur_px + (wy + pfy + sum_by), sv = hold_x * cur_px + hold_y;
    if (!isfinite(v) || !isfinite(sv)) return 405;
    if (v < min_nav) min_nav = v; if (v > peak_nav) peak_nav = v; if ((sv - v) > max_ash) max_ash = sv - v;
  }
  if (!cur_valid) return 402;
  if (!isfinite(min_nav) || !isfinite(peak_nav) || !isfinite(max_ash)) return 405;
  *min_nav_p = min_nav; *peak_nav_p = peak_nav; *max_ash_p = max_ash;
  *end_p_out = cur_px; *end_x_out = wx + pfx + sum_bx; *end_y_out = wy + pfy + sum_by; *efx_out = efx; *efy_out = efy;
  return 0;
}
int build_paper_ops_c(
  double anchor, double step_bps, const double *lut, double p0, double s_last_t, double flow_sol, int has_flow, double fw, int has_fw,
  double horizon_sec, int steps, double fee_bps, double proto_share, double max_ref_age, int regime_code, double vol, int use_emp, const int32_t *emp_paths,
  int pool_base_id, int pool_len, const double *pool_ext, int max_ops, int32_t *out_offsets, int32_t *out_lengths, double *out_weights, int32_t *out_off1, double *out_ops
) {
  if (!isfinite(p0) || p0 <= 0.0) return -405;
  int mid = 0;
  if (calc_bin_id_safe(anchor, step_bps, p0, &mid) != 0) return -405;
  double step = 1.0 + step_bps / 10000.0; double step_sec = horizon_sec / (double)steps;
  double d_exp = (step_bps <= 30.0) ? 0.08 : 0.30; double r_scale = (step_bps <= 30.0) ? 0.80 : 0.62;
  double denom_h = (2.0 * fw) > horizon_sec ? (2.0 * fw) : horizon_sec;
  double h_scale = (has_fw && fw > 0.0) ? (pow((2.0 * fw) / denom_h, d_exp) * r_scale) : 1.0;
  double step_vol = (has_fw && fw > 0.0 && has_flow) ? (flow_sol * step_sec / fw * h_scale) : 0.0;
  double lstep = log(step);
  if (!isfinite(lstep) || lstep <= 0.0) return -405;
  double amp_raw = (vol > 0.0 && isfinite(vol) ? vol : 0.02) / lstep;
  int amp = (!isfinite(amp_raw) || amp_raw >= 8.0) ? 8 : (amp_raw <= 2.0 ? 2 : js_round(amp_raw));
  int half_step = js_round(amp / 2.0); if (half_step < 1) half_step = 1;
  double half_n = (steps / 2.0) > 1.0 ? (steps / 2.0) : 1.0; double rem_n = (steps - half_n) > 1.0 ? (steps - half_n) : 1.0;
  int stress_end = js_round(amp * 1.5); if (stress_end < 2) stress_end = 2; double fee_mult = (fee_bps / 10000.0) * (1.0 - proto_share);
  static const double W_EMP[5] = {0.15, 0.225, 0.25, 0.225, 0.15}; static const double W_SYN[5] = {0.30, 0.20, 0.20, 0.20, 0.10}; int cur = 0;
  for (int j = 0; j < 5; j++) {
    out_weights[j] = use_emp ? W_EMP[j] : W_SYN[j]; out_offsets[j] = cur;
    for (int i = 1; i <= steps; i++) {
      int prev_off = 0, cur_off = 0;
      if (use_emp) { cur_off = emp_paths[j * steps + (i - 1)]; prev_off = (i == 1) ? 0 : emp_paths[j * steps + (i - 2)]; }
      else {
        int add_d = (j == 0 || j == 3);
        for (int pass = 0; pass < 2; pass++) {
          int k = (pass == 0) ? (i - 1) : i; if (pass == 0 && i == 1) { prev_off = 0; continue; }
          int fn_v = 0;
          if (j == 0) fn_v = js_round(amp * sin(k * 3.14159265358979323846 / 2.0));
          else if (j == 1) fn_v = js_round(k * half_step / half_n);
          else if (j == 2) fn_v = -js_round(k * half_step / half_n);
          else if (j == 3) fn_v = (k <= half_n) ? js_round(k * half_step / half_n) : js_round((steps - k) * half_step / rem_n);
          else fn_v = -js_round(k * stress_end / (double)steps);
          int doff = add_d ? (regime_code * js_round(k * half_step / (double)steps)) : 0;
          if (pass == 0) prev_off = fn_v + doff; else cur_off = fn_v + doff;
        }
      }
      if (i == 1) out_off1[j] = cur_off;
      int bid = mid + cur_off, previous = mid + prev_off; double px = fast_price(anchor, step_bps, lut, bid);
      if (!isfinite(px) || px <= 0.0) return -405;
      double t = s_last_t + horizon_sec * i / (double)steps; if (cur + 1 > max_ops) return -1;
      double *mop = out_ops + cur * 10;
      mop[0] = 0.0; mop[1] = t; mop[2] = px; mop[3] = 1.0; mop[4] = t + max_ref_age; mop[5] = 0.0; mop[6] = 0.0; mop[7] = 0.0; mop[8] = 0.0; mop[9] = 0.0; cur++;
      int pidx = bid - pool_base_id; double ext = (pidx >= 0 && pidx < pool_len) ? pool_ext[pidx] : 0.0;
      int lo = (previous < bid ? previous : bid) + 1; int hi = (previous > bid ? previous : bid);
      int c_ids[64]; double c_exts[64]; int nc = 0;
      for (int k = lo; k < hi; k++) { int kidx = k - pool_base_id; double lv = (kidx >= 0 && kidx < pool_len) ? pool_ext[kidx] : 0.0; if (lv > 0.0 && isfinite(lv)) { if (nc >= 60) return -1; c_ids[nc] = k; c_exts[nc] = lv; nc++; } }
      if (step_vol <= 0.0 || !(ext > 0.0 && isfinite(ext))) continue;
      int b_buy = (cur_off >= prev_off) ? 0 : 1; int w_ids[64], w_buys[64], nw = 0; double w_exts[64], w_vols[64];
      if (nc == 0) {
        double rw[3]; w_ids[0] = bid; w_exts[0] = ext; rw[0] = 0.50; w_buys[0] = b_buy; nw = 1;
        int lidx = (bid - 1) - pool_base_id, ridx = (bid + 1) - pool_base_id;
        double le = (lidx >= 0 && lidx < pool_len) ? pool_ext[lidx] : 0.0; double re = (ridx >= 0 && ridx < pool_len) ? pool_ext[ridx] : 0.0;
        if (le > 0.0 && isfinite(le)) { w_ids[nw] = bid - 1; w_exts[nw] = le; rw[nw] = 0.25; w_buys[nw] = ((bid - 1) < mid) ? 1 : b_buy; nw++; }
        if (re > 0.0 && isfinite(re)) { w_ids[nw] = bid + 1; w_exts[nw] = re; rw[nw] = 0.25; w_buys[nw] = ((bid + 1) > mid) ? 0 : b_buy; nw++; }
        double wt = 0.0; for (int u = 0; u < nw; u++) wt += rw[u]; for (int u = 0; u < nw; u++) w_vols[u] = step_vol * (rw[u] / wt);
      } else {
        double ve = step_vol / (double)(nc + 1);
        for (int u = 0; u < nc; u++) { w_ids[nw] = c_ids[u]; w_exts[nw] = c_exts[u]; w_vols[nw] = ve; w_buys[nw] = b_buy; nw++; }
        w_ids[nw] = bid; w_exts[nw] = ext; w_vols[nw] = ve; w_buys[nw] = b_buy; nw++;
      }
      if (cur + nw > max_ops) return -1;
      for (int u = 0; u < nw; u++) {
        double b_px = fast_price(anchor, step_bps, lut, w_ids[u]);
        if (!isfinite(b_px) || b_px <= 0.0) return -405;
        double qty = w_vols[u] / b_px, fee = qty * fee_mult;
        double *sop = out_ops + cur * 10; sop[0] = 1.0; sop[1] = t; sop[2] = (double)w_ids[u]; sop[3] = b_px; sop[4] = qty;
        sop[5] = w_exts[u]; sop[6] = w_buys[u] ? fee : 0.0; sop[7] = w_buys[u] ? 0.0 : (fee * b_px);
        sop[8] = (double)w_buys[u]; sop[9] = (w_vols[u] > 0.5 * w_exts[u] || step_sec >= 180.0) ? 1.0 : 0.0; cur++;
      }
    }
    out_lengths[j] = cur - out_offsets[j];
  }
  return cur;
}
void eval_scenarios_batch(
  int K, int S, int32_t *io_err, const int32_t *atypes, const double *plan_params, const double *wb_all, const double *wa_all, const double *s_scalars,
  int n_sbins, const int32_t *sb_ids, const double *sb_xy_liq,
  const double *m0_params, const double *st0_all, const int32_t *nb0_all, const double *bins0_all,
  int has_pool_bins, int pool_base_id, int pool_len, const double *pool_ext,
  const double *sc_step1, const int32_t *sc_offsets, const int32_t *sc_lengths, const double *all_ops,
  const double *norm_w, const double *cfg, const double *lut, double *out_scen, double *out_scores
) {
  double s_efx = s_scalars[4], s_efy = s_scalars[5], s_cost = s_scalars[6];
  double s_ext = s_scalars[12], s_base_x = s_scalars[13], s_base_y = s_scalars[14], delay = s_scalars[15];
  double t0 = m0_params[0], p0 = m0_params[1], exp0 = m0_params[2];
  double hold_x = m0_params[3], hold_y = m0_params[4], base = m0_params[5];
  double max_ref_age = cfg[12], max_share_eps = cfg[7] + EPS;
  for (int k = 0; k < K; k++) {
    if (io_err[k] != 0) continue;
    if (!isfinite(p0) || p0 <= 0.0 || !isfinite(base) || base <= 0.0) { io_err[k] = 405; continue; }
    int atype = atypes[k], need_sub = (atype != 0); const double *pp = plan_params + k * 5;
    BinRow bins0[MAX_BINS]; int nb0 = nb0_all[k]; const double *bk0 = bins0_all + k * MAX_BINS * 4;
    for (int i = 0; i < nb0; i++) { bins0[i].id = (int)bk0[i * 4]; bins0[i].x = bk0[i * 4 + 1]; bins0[i].y = bk0[i * 4 + 2]; bins0[i].liq = bk0[i * 4 + 3]; }
    const double *sk0 = st0_all + k * 11; double losses[16], alosses[16], tlosses[16];
    double exp_pnl = 0.0, exp_alpha = 0.0, exp_fee = 0.0, exp_cost = 0.0, inv_pen = 0.0;
    for (int j = 0; j < S; j++) {
      const double *ops = all_ops + sc_offsets[j] * 10; int n_ops = sc_lengths[j], rc = 0;
      double min_nav = base, peak_nav = base, max_ash = 0.0;
      double end_p = 0.0, end_x = 0.0, end_y = 0.0, efx = 0.0, efy = 0.0, end_cost = 0.0, end_ext = 0.0;
      if (!need_sub || delay == 0.0) {
        BinRow sb_local[MAX_BINS]; const BinRow *b_use = bins0; int nb_use = nb0; double wx, wy, pfx, pfy;
        if (need_sub) { wx = sk0[0]; wy = sk0[1]; pfx = sk0[2]; pfy = sk0[3]; efx = sk0[4]; efy = sk0[5]; end_cost = sk0[6]; end_ext = sk0[7]; }
        else {
          wx = s_scalars[0]; wy = s_scalars[1]; pfx = s_scalars[2]; pfy = s_scalars[3];
          efx = s_scalars[4]; efy = s_scalars[5]; end_cost = s_scalars[6]; end_ext = s_scalars[12];
          for (int i = 0; i < n_sbins; i++) { sb_local[i].id = sb_ids[i]; sb_local[i].x = sb_xy_liq[i * 3]; sb_local[i].y = sb_xy_liq[i * 3 + 1]; sb_local[i].liq = sb_xy_liq[i * 3 + 2]; }
          b_use = sb_local; nb_use = n_sbins;
        }
        double v0 = (wx + pfx) * p0 + (wy + pfy), sv0 = hold_x * p0 + hold_y;
        for (int i = 0; i < nb_use; i++) v0 += b_use[i].x * p0 + b_use[i].y;
        if (!isfinite(v0) || !isfinite(sv0)) { rc = 405; goto post_run; }
        if (v0 < min_nav) min_nav = v0; if (v0 > peak_nav) peak_nav = v0; if ((sv0 - v0) > max_ash) max_ash = sv0 - v0;
        rc = run_ops_c(ops, n_ops, 0, wx, wy, pfx, pfy, efx, efy, b_use, nb_use, p0, 1, t0, exp0, max_ref_age, max_share_eps, hold_x, hold_y, &min_nav, &peak_nav, &max_ash, &end_p, &end_x, &end_y, &efx, &efy);
      } else {
        const double *s1 = sc_step1 + j * 10;
        double t1 = s1[0], px1 = s1[1], exp1 = s1[3], depth1 = s1[5];
        int val1 = (int)s1[2], has_d1 = (int)s1[4], paper1 = (int)s1[6], adm1 = (int)s1[7], tb1 = (int)s1[8], ta1 = (int)s1[9];
        if (!isfinite(px1) || px1 <= 0.0) { rc = 405; goto post_run; }
        if (!(val1 && t1 <= exp1)) { rc = 401; goto post_run; }
        double v1_pre = hold_x * px1 + hold_y;
        if (!isfinite(v1_pre)) { rc = 405; goto post_run; }
        if (v1_pre < min_nav) min_nav = v1_pre; if (v1_pre > peak_nav) peak_nav = v1_pre;
        double wx = s_scalars[0], wy = s_scalars[1], pfx = s_scalars[2], pfy = s_scalars[3];
        efx = s_scalars[4]; efy = s_scalars[5]; end_cost = s_scalars[6]; end_ext = s_scalars[12];
        double turnover = s_scalars[7], reb_turn = s_scalars[8], last_act_t = s_scalars[10], init_nav = s_scalars[11]; int rebalances = (int)s_scalars[9];
        BinRow bins1[MAX_BINS]; int nb1 = n_sbins;
        for (int i = 0; i < n_sbins; i++) { bins1[i].id = sb_ids[i]; bins1[i].x = sb_xy_liq[i * 3]; bins1[i].y = sb_xy_liq[i * 3 + 1]; bins1[i].liq = sb_xy_liq[i * 3 + 2]; }
        int arc = apply_candidate_c(
          atype, pp[0], (int)pp[1], pp[2], pp[3], pp[4], wb_all + k * 16, wa_all + k * 16,
          &wx, &wy, &pfx, &pfy, &end_cost, turnover, &reb_turn, &rebalances, last_act_t, init_nav, end_ext, bins1, &nb1,
          t1, px1, val1, has_d1, depth1, paper1, 0, 0.0, 1, 0, 0, 0, 0, 0, has_pool_bins, pool_base_id, pool_len, pool_ext, NULL, 0, cfg, lut
        );
        if (arc != 0) { rc = (arc == 405) ? 405 : 404; goto post_run; }
        if (atype == 3 || atype == 4) {
          if (!(val1 && t1 <= exp1 && 0.0 <= max_ref_age)) { rc = 404; goto post_run; }
          if (rebalances > (int)cfg[10] || (reb_turn + turnover) > cfg[11] || !adm1) { rc = 404; goto post_run; }
          if (tb1) { for (int i = 0; i < nb1; i++) if (bins1[i].y > EPS) { rc = 404; goto post_run; } }
          if (ta1) { for (int i = 0; i < nb1; i++) if (bins1[i].x > EPS) { rc = 404; goto post_run; } }
          RiskRes r1 = calc_risk_c(wx, wy, pfx, pfy, bins1, nb1, init_nav, end_ext, cfg[0], cfg[1], lut, cfg[6], cfg[4], cfg[3], cfg[2], cfg[5], px1, val1, has_d1, depth1);
          if (r1.numeric_invalid) { rc = 405; goto post_run; }
          if (r1.viol_mask != 0) { rc = 404; goto post_run; }
        }
        double v1_post = (wx + pfx) * px1 + (wy + pfy); for (int i = 0; i < nb1; i++) v1_post += bins1[i].x * px1 + bins1[i].y;
        if (!isfinite(v1_post)) { rc = 405; goto post_run; }
        if (v1_post < min_nav) min_nav = v1_post; if (v1_post > peak_nav) peak_nav = v1_post; if ((v1_pre - v1_post) > max_ash) max_ash = v1_pre - v1_post;
        rc = run_ops_c(ops, n_ops, 1, wx, wy, pfx, pfy, efx, efy, bins1, nb1, px1, 1, t1, exp1, max_ref_age, max_share_eps, hold_x, hold_y, &min_nav, &peak_nav, &max_ash, &end_p, &end_x, &end_y, &efx, &efy);
      }
    post_run:
      if (rc != 0) { io_err[k] = rc; break; }
      double end_nav = end_x * end_p + end_y, end_hodl = s_base_x * end_p + s_base_y;
      double inc_alpha = (end_nav - end_hodl - end_ext) - ((hold_x * end_p + hold_y) - end_hodl - s_ext);
      double pnl = end_nav - base;
      double loss = (base - min_nav) > 0.0 ? (base - min_nav) : 0.0; double aloss = max_ash > 0.0 ? max_ash : 0.0;
      double tloss = (base - end_nav) > 0.0 ? (base - end_nav) : 0.0; double ratio = end_nav > EPS ? (end_x * end_p / end_nav) : 0.0;
      double fee = (efx * end_p + efy) - (s_efx * end_p + s_efy), c_delta = end_cost - s_cost;
      if (!isfinite(min_nav) || !isfinite(peak_nav) || !isfinite(max_ash) || !isfinite(end_p) || end_p <= 0.0 ||
          !isfinite(end_nav) || !isfinite(inc_alpha) || !isfinite(pnl) || !isfinite(loss) || !isfinite(aloss) ||
          !isfinite(tloss) || !isfinite(ratio) || !isfinite(fee) || !isfinite(c_delta)) {
        io_err[k] = 405; break;
      }
      double *os = out_scen + (k * S + j) * 8;
      os[0] = inc_alpha; os[1] = pnl; os[2] = loss; os[3] = aloss; os[4] = tloss; os[5] = ratio; os[6] = fee; os[7] = c_delta;
      double wj = norm_w[j], dr = ratio - cfg[15];
      exp_alpha += inc_alpha * wj; exp_pnl += pnl * wj; exp_fee += fee * wj; exp_cost += c_delta * wj;
      inv_pen += (dr * dr) * wj; losses[j] = loss; alosses[j] = aloss; tlosses[j] = tloss;
    }
    if (io_err[k] != 0) continue;
    double tail = cvar_5(losses, norm_w, S, cfg[16]);
    double acvar = cvar_5(alosses, norm_w, S, cfg[16]);
    double tcvar = cvar_5(tlosses, norm_w, S, cfg[16]);
    double *sc_out = out_scores + k * 8;
    sc_out[0] = exp_alpha - cfg[13] * acvar - cfg[14] * inv_pen;
    sc_out[1] = exp_pnl; sc_out[2] = exp_alpha; sc_out[3] = exp_fee; sc_out[4] = exp_cost; sc_out[5] = tail; sc_out[6] = acvar; sc_out[7] = tcvar;
    if (!isfinite(sc_out[0]) || !isfinite(sc_out[1]) || !isfinite(sc_out[2]) || !isfinite(sc_out[3]) ||
        !isfinite(sc_out[4]) || !isfinite(sc_out[5]) || !isfinite(sc_out[6]) || !isfinite(sc_out[7])) {
      io_err[k] = 405; continue;
    }
  }
}
"""
_ERR_MAP = {101: 'REPOSITION_REQUIRES_POSITION', 102: 'REPOSITION_COOLDOWN', 103: 'REBALANCE_BUDGET', 104: 'reference required for action', 105: 'insufficient SOL for cost', 106: 'OPEN requires flat position', 201: 'EMPTY_DEPLOYMENT', 202: 'FORECAST_VOLUME_EVIDENCE_UNAVAILABLE', 203: 'FORECAST_LIQUIDITY_COVERAGE_INCOMPLETE', 204: 'MARKET_ADMISSION', 205: 'TOXIC_BID', 206: 'TOXIC_ASK', 401: 'SCENARIO_PATH_REFERENCE_UNAVAILABLE', 402: 'SCENARIO_END_REFERENCE_UNAVAILABLE', 403: 'FROZEN_PATH_SHARE_LIMIT', 404: 'SCENARIO_EXECUTION_UNAVAILABLE', 405: 'SCENARIO_NUMERIC_INVALID', 501: 'PAPER_SHARE_DUST_OR_RANGE', 502: 'BIN_NOT_OBSERVED_OR_DUPLICATE', 503: 'PAPER_SHARE_EMPTY_BIN_OR_DEPOSIT', 504: 'PAPER_SHARE_ORDER_STATE', 505: 'PAPER_SHARE_WRONG_SIDE', 506: 'PAPER_SHARE_NONPROPORTIONAL_DEPOSIT', 507: 'PAPER_SHARE_LIMIT_OR_DUST', 508: 'PAPER_SHARE_CONFIGURED_LIMIT', 509: 'EXACT_BUDGET_EXCEEDED', 510: 'INVALID_RESEARCH_AMOUNT', 511: 'RAW_AMOUNT_OVERFLOW', 512: 'PAPER_SHARE_PRINCIPAL_DOMAIN'}
_VIOL_NAMES = ((1, 'EXIT_CAPACITY'), (2, 'SOL_RESERVE'), (4, 'INVENTORY_QUANTITY'), (8, 'INVENTORY_RATIO'), (16, 'STRESS_LOSS'))
def _load_c_lib() -> ct.CDLL | None:
    if os.environ.get('DLMMIP_DISABLE_C') == '1':
        return None
    digest = hashlib.sha256(_C_SRC.encode('utf-8')).hexdigest()[:16]; lib = None
    for base_dir in (Path.home() / '.cache' / 'dlmmip_ckernel', Path(tempfile.gettempdir())):
        try:
            base_dir.mkdir(parents=True, exist_ok=True); so_path = base_dir / f'dlmmip_ckernel_v3_{digest}.so'
            if not so_path.is_file():
                c_path = base_dir / f'dlmmip_ckernel_v3_{digest}_{os.getpid()}.c'; tmp_so = base_dir / f'dlmmip_ckernel_v3_{digest}_{os.getpid()}.so'
                try:
                    c_path.write_text(_C_SRC, encoding='utf-8')
                    subprocess.run(['cc', '-O3', '-shared', '-fPIC', str(c_path), '-lm', '-o', str(tmp_so)], check=True, capture_output=True, timeout=15)
                    tmp_so.replace(so_path)
                finally:
                    c_path.unlink(missing_ok=True); tmp_so.unlink(missing_ok=True)
            lib = ct.CDLL(str(so_path)); break
        except Exception:
            lib = None
    if lib is None:
        return None
    try:
        p_i32, p_u8, p_u64, p_f64 = (ct.POINTER(ct.c_int32), ct.POINTER(ct.c_uint8), ct.POINTER(ct.c_uint64), ct.POINTER(ct.c_double))
        lib.eval_t0_batch.argtypes = [ct.c_int, p_i32, p_f64, p_f64, p_f64, p_f64, ct.c_int, p_i32, p_f64, p_f64, ct.c_uint64, ct.c_uint64, ct.c_int, ct.c_int, ct.c_int, ct.c_int, ct.c_int, p_f64, p_u8, ct.c_int, ct.c_int, ct.c_int, ct.c_int, ct.c_int, ct.c_int, ct.c_int, ct.c_int, ct.c_int, p_u64, ct.c_int, ct.c_int, p_u64, p_f64, p_f64, p_i32, p_f64, p_f64, p_i32, p_f64]
        lib.eval_t0_batch.restype = None
        lib.eval_scenarios_batch.argtypes = [ct.c_int, ct.c_int, p_i32, p_i32, p_f64, p_f64, p_f64, p_f64, ct.c_int, p_i32, p_f64, p_f64, p_f64, p_i32, p_f64, ct.c_int, ct.c_int, ct.c_int, p_f64, p_f64, p_i32, p_i32, p_f64, p_f64, p_f64, p_f64, p_f64, p_f64]
        lib.eval_scenarios_batch.restype = None
        lib.build_paper_ops_c.argtypes = [ct.c_double, ct.c_double, p_f64, ct.c_double, ct.c_double, ct.c_double, ct.c_int, ct.c_double, ct.c_int, ct.c_double, ct.c_int, ct.c_double, ct.c_double, ct.c_double, ct.c_int, ct.c_double, ct.c_int, p_i32, ct.c_int, ct.c_int, p_f64, ct.c_int, p_i32, p_i32, p_f64, p_i32, p_f64]
        lib.build_paper_ops_c.restype = ct.c_int; return lib
    except Exception:
        return None
_LIB = _load_c_lib(); AVAILABLE = _LIB is not None; _ATYPE_MAP = {'HOLD': 0, 'NO_LP': 0, 'REDUCE': 1, 'REMOVE_AND_HOLD': 2, 'OPEN': 3, 'REPOSITION': 4}
_DUMMY_U64 = np.zeros(7, dtype=np.uint64); _DUMMY_I32 = np.zeros(1, dtype=np.int32); _DUMMY_U8 = np.zeros(1, dtype=np.uint8)
_DUMMY_F64 = np.zeros((1, 3), dtype=np.float64)
_SCRATCH_TLS = threading.local()
_SCRATCH_MAX_KEYS = 32
def _get_scratch(K: int, S: int, steps_i: int) -> tuple[np.ndarray, ...]:
    pool: OrderedDict[tuple[int, int], tuple[np.ndarray, ...]] | None = getattr(_SCRATCH_TLS, 'pool', None)
    if pool is None:
        pool = OrderedDict()
        _SCRATCH_TLS.pool = pool
    key = (K, S); hit = pool.get(key); req_ops = max(1024, 5 * steps_i * 64)
    if hit is None or hit[13].shape[0] < req_ops:
        hit = (np.empty(16, dtype=np.float64), np.empty(11, dtype=np.float64), np.empty(17, dtype=np.float64), np.empty(K, dtype=np.int32), np.empty((K, 10), dtype=np.float64), np.empty((K, 11), dtype=np.float64), np.empty(K, dtype=np.int32), np.empty((K, 64, 4), dtype=np.float64), np.empty((K, S, 8), dtype=np.float64), np.empty((K, 8), dtype=np.float64), np.empty(max(5, S), dtype=np.int32), np.empty(max(5, S), dtype=np.int32), np.empty(5, dtype=np.int32), np.empty((req_ops, 10), dtype=np.float64), np.empty((max(5, S), 10), dtype=np.float64), np.empty(6, dtype=np.float64), np.empty(max(5, S), dtype=np.float64))
        if key not in pool and len(pool) >= _SCRATCH_MAX_KEYS:
            pool.popitem(last=False)
        pool[key] = hit
    pool.move_to_end(key)
    return hit
def _decode_err(code: int) -> str:
    return ','.join((name for bit, name in _VIOL_NAMES if code - 300 & bit)) if 300 < code < 400 else _ERR_MAP.get(code, f'ERR_{code}')
def evaluate_plans_c(s: dict[str, Any], c: dict[str, Any], unique_plans: list[dict[str, Any]], scenarios: list[dict[str, Any]], g: dict[str, Any], pre_fn: Callable[[list[dict[str, Any]]], str | None] | None, *, lut: np.ndarray, weights_fn: Callable[[int, str, float, float], tuple[float, ...]], fallback_eval_fn: Callable[..., dict[str, Any]], classify_fn: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]], market_admission_fn: Callable[[dict[str, Any]], bool], c_alloc_ctx: dict[str, Any] | None=None, compact_candidates: bool=False, c_paper_forecast: bool=False, plan_cache_key: Any=None, forecast_fn: Callable[[dict[str, Any], dict[str, Any]], list[dict[str, Any]]] | None=None) -> list[dict[str, Any]] | None:
    if _LIB is None or (not c_paper_forecast and len(scenarios) > 16) or len(s['bins']) > 64:
        return None
    m0 = s['market']; p0 = float(m0['ref']['price'])
    if not math.isfinite(p0) or p0 <= 0.0:
        return [{'action': a, 'feasible': False, 'reason': 'SCENARIO_NUMERIC_INVALID'} for a in unique_plans]
    wx0, wy0, pfx0, pfy0 = (float(s['wallet']['x']), float(s['wallet']['y']), float(s['pendingFees']['x']), float(s['pendingFees']['y']))
    hold_x, hold_y = (wx0 + pfx0 + sum((b['x'] for b in s['bins'])), wy0 + pfy0 + sum((b['y'] for b in s['bins']))); base = hold_x * p0 + hold_y
    if not math.isfinite(base) or base <= 0.0:
        return [{'action': a, 'feasible': False, 'reason': 'SCENARIO_BASE_INVALID'} for a in unique_plans]
    results: list[dict[str, Any] | None] = [None] * len(unique_plans); batch_indices: list[int] = []
    fb_scenarios = scenarios
    for idx, act in enumerate(unique_plans):
        sp = act.get('spec')
        if act.get('acquireSol') or act['type'] not in _ATYPE_MAP or (sp and int(sp['width']) > 16):
            if c_paper_forecast and not fb_scenarios:
                if forecast_fn is not None:
                    fb_scenarios = forecast_fn(s, c)
                else:
                    from .engine import forecast as _lazy_forecast
                    fb_scenarios = _lazy_forecast(s, c, pre_regime=g)
            results[idx] = fallback_eval_fn(s, c, act, fb_scenarios, pre_filter=pre_fn, precomputed_regime=g)
        else:
            batch_indices.append(idx)
    K = len(batch_indices)
    if K == 0:
        return results
    atypes = np.empty(K, dtype=np.int32); plan_params = np.zeros((K, 5), dtype=np.float64); wb_all = np.zeros((K, 16), dtype=np.float64)
    wa_all = np.zeros((K, 16), dtype=np.float64)
    for k, idx in enumerate(batch_indices):
        act = unique_plans[idx]; at = _ATYPE_MAP[act['type']]; atypes[k] = at
        if at == 1:
            plan_params[k, 0] = float(act.get('fraction', 0.5))
        elif at in (3, 4):
            sp = act['spec']; w = int(sp['width'])
            plan_params[k, 1], plan_params[k, 2], plan_params[k, 3], plan_params[k, 4] = (w, float(sp['bidFraction']), float(sp['askFraction']), float(sp.get('active', 0.0)))
            wb_all[k, :w] = weights_fn(w, sp['shape'], sp.get('alphaBid', 0.5), sp.get('skewBid', 0.0))
            wa_all[k, :w] = weights_fn(w, sp['shape'], sp.get('alphaAsk', 0.5), sp.get('skewAsk', 0.0))
    S_est = 5 if c_paper_forecast else len(scenarios)
    s_scalars, m0_t0, cfg_arr, out_err, out_risk, out_st0, out_nbins, out_bins, out_scen, out_scores, _sc_off_b, _sc_len_b, _off1_b, _ops_b, _sc_s1_b, m0_s, _nw_b = _get_scratch(K, S_est, int(c['forecastSteps']))
    s_scalars[:] = (wx0, wy0, pfx0, pfy0, float(s['feesEarned']['x']), float(s['feesEarned']['y']), float(s['cost']), float(s['turnover']), float(s['rebalanceTurnover']), float(s['rebalances']), float(s['lastActionTime']), float(s['initialNav']), float(s['externalFlows']), float(s['baseline']['x']), float(s['baseline']['y']), float(c['executionDelaySeconds']))
    n_sbins = len(s['bins']); sb_ids = np.array([int(b['id']) for b in s['bins']], dtype=np.int32) if n_sbins else _DUMMY_I32
    sb_xy_liq = np.array([[float(b['x']), float(b['y']), float(b['liquidity'])] for b in s['bins']], dtype=np.float64) if n_sbins else _DUMMY_F64
    ed = m0.get('exitDepth'); has_depth = int(isinstance(ed, (int, float)) and (not isinstance(ed, bool)) and math.isfinite(ed) and (ed >= 0.0))
    abr = m0.get('activeBinRatio'); has_abr = int(abr is not None and isinstance(abr, (int, float)) and (not isinstance(abr, bool)) and math.isfinite(abr))
    araw = m0.get('activeBinRaw'); has_araw = int(araw is not None)
    xr, yr, dx, dy = (int(araw['xRaw']), int(araw['yRaw']), int(araw['decimalsX']), int(araw['decimalsY'])) if has_araw else (0, 0, 0, 0)
    is_paper = int(m0.get('paperTargetMode') is True)
    m0_t0[:] = (float(s['lastTime']), p0, int(bool(m0.get('ref', {}).get('valid'))), has_depth, float(ed) if has_depth else 0.0, is_paper, has_abr, float(abr) if has_abr else 0.0, int(m0.get('activeBinAllowed', True) is not False), has_araw, 0.0)
    anchor_p = float(c['anchorPrice']); step_bps_v = float(c['binStepBps'])
    if not math.isfinite(anchor_p) or anchor_p <= 0.0 or not math.isfinite(step_bps_v) or step_bps_v <= 0.0:
        return [{'action': a, 'feasible': False, 'reason': 'SCENARIO_NUMERIC_INVALID'} for a in unique_plans]
    if c_alloc_ctx is not None and 'poolExt' in c_alloc_ctx:
        has_pb, pool_base_id, pool_len = (int(c_alloc_ctx['hasPb']), int(c_alloc_ctx['baseId']), int(c_alloc_ctx['poolLen']))
        pool_ext, pool_blocked = (c_alloc_ctx['poolExt'], c_alloc_ctx['poolBlocked'])
    else:
        pb_dict: dict[int, float] = s.get('poolBins') or {}; has_pb = int(bool(pb_dict))
        ls_v = math.log(1.0 + step_bps_v / 10000.0)
        if not math.isfinite(ls_v) or ls_v <= 0.0:
            return [{'action': a, 'feasible': False, 'reason': 'SCENARIO_NUMERIC_INVALID'} for a in unique_plans]
        ratio_v = p0 / anchor_p
        log_ratio_v = math.log(ratio_v) if math.isfinite(ratio_v) and 1e-290 <= ratio_v <= 1e290 else (math.log(p0) - math.log(anchor_p))
        raw_mid = log_ratio_v / ls_v
        if not math.isfinite(raw_mid) or abs(raw_mid) > 2_000_000_000.0:
            return [{'action': a, 'feasible': False, 'reason': 'SCENARIO_NUMERIC_INVALID'} for a in unique_plans]
        mid0 = int(math.floor(raw_mid + 0.5))
        pool_base_id, pool_len = (mid0 - 128, 257 if has_pb else 0); pool_ext = np.zeros(max(1, pool_len), dtype=np.float64)
        pool_blocked = np.zeros(max(1, pool_len), dtype=np.uint8)
        if has_pb:
            blk = m0.get('blockedBinsSet')
            if blk is None:
                blk = set(m0.get('blockedBins') or ())
            for bid_k, ext_v in pb_dict.items():
                off = int(bid_k) - pool_base_id
                if 0 <= off < pool_len:
                    pool_ext[off] = float(ext_v)
                    if bid_k in blk:
                        pool_blocked[off] = 1
    use_c_alloc = int(c_alloc_ctx is not None and 'rawBins' in c_alloc_ctx)
    if use_c_alloc:
        aid_c, dx_dec, dy_dec = (int(c_alloc_ctx['aid']), int(c_alloc_ctx['dx']), int(c_alloc_ctx['dy']))
        raw_ap = np.asarray(c_alloc_ctx['allocParams'], dtype=np.uint64)
        if raw_ap.shape[0] == 5:
            alloc_u64 = np.array([raw_ap[0], 0, raw_ap[1], 0, raw_ap[2], raw_ap[3], raw_ap[4]], dtype=np.uint64)
        else:
            alloc_u64 = raw_ap
        raw_base_id, raw_len, raw_bins = (int(c_alloc_ctx['baseId']), int(c_alloc_ctx['poolLen']), c_alloc_ctx['rawBins'])
    else:
        aid_c = dx_dec = dy_dec = raw_base_id = raw_len = 0; alloc_u64 = raw_bins = _DUMMY_U64
    vol_bad = int(not is_paper and any((v.get('volumeDiagnostic') and (not v['volumeDiagnostic'].get('flowWindowSeconds') or v['volumeDiagnostic'].get('modeledVolumeSol', 0) <= 0) for v in scenarios)))
    cov_bad = int(not is_paper and any((v.get('volumeDiagnostic') and (v['volumeDiagnostic'].get('missingLiquiditySteps', 0) > 0 or v['volumeDiagnostic'].get('missingCrossedBins', 0) > 0) for v in scenarios)))
    cfg_arr[:] = (float(c['anchorPrice']), float(c['binStepBps']), float(c['maxInventoryRatio']), float(c['maxInventoryTokens']), float(c['minSolReserve']), float(c['maxLossSol']), float(c['stressDrop']), float(c['maxBinShare']), float(c['operationCostSol']), float(c['cooldownSeconds']), float(c['maxRebalances']), float(c['maxTurnoverSol']), float(c['maxReferenceAge']), float(c['lambda']), float(c['kappaSol']), float(c['targetRatio']), float(c['beta']))
    out_err.fill(0); p_i32, p_u8, p_u64, p_f64 = (ct.POINTER(ct.c_int32), ct.POINTER(ct.c_uint8), ct.POINTER(ct.c_uint64), ct.POINTER(ct.c_double))
    _LIB.eval_t0_batch(K, atypes.ctypes.data_as(p_i32), plan_params.ctypes.data_as(p_f64), wb_all.ctypes.data_as(p_f64), wa_all.ctypes.data_as(p_f64), s_scalars.ctypes.data_as(p_f64), n_sbins, sb_ids.ctypes.data_as(p_i32), sb_xy_liq.ctypes.data_as(p_f64), m0_t0.ctypes.data_as(p_f64), xr, yr, dx, dy, has_pb, pool_base_id, pool_len, pool_ext.ctypes.data_as(p_f64), pool_blocked.ctypes.data_as(p_u8), vol_bad, cov_bad, int(market_admission_fn(g)), int('TOXIC_BID' in g['flags']), int('TOXIC_ASK' in g['flags']), use_c_alloc, aid_c, dx_dec, dy_dec, alloc_u64.ctypes.data_as(p_u64), raw_base_id, raw_len, raw_bins.ctypes.data_as(p_u64), cfg_arr.ctypes.data_as(p_f64), lut.ctypes.data_as(p_f64), out_err.ctypes.data_as(p_i32), out_risk.ctypes.data_as(p_f64), out_st0.ctypes.data_as(p_f64), out_nbins.ctypes.data_as(p_i32), out_bins.ctypes.data_as(p_f64))
    custom_err: dict[int, str] = {}
    if not use_c_alloc and pre_fn is not None:
        for k in range(K):
            if out_err[k] == 0 and atypes[k] in (3, 4):
                nb = int(out_nbins[k]); bk = out_bins[k]
                err_s = pre_fn([{'id': int(bk[i, 0]), 'x': float(bk[i, 1]), 'y': float(bk[i, 2]), 'liquidity': float(bk[i, 3])} for i in range(nb)])
                if err_s is not None:
                    out_err[k] = 999; custom_err[k] = err_s
    if c_paper_forecast:
        S = 5; emp_p = m0.get('empiricalBinPaths')
        use_emp = int(isinstance(emp_p, list) and len(emp_p) == 5 and all((isinstance(r, list) and len(r) >= 1 for r in emp_p)))
        sc_names = ('emp_q0', 'emp_q1', 'emp_q2', 'emp_q3', 'emp_q4') if use_emp else ('range', 'up', 'down', 'whipsaw', 'stress')
        norm_w_list = [0.15, 0.225, 0.25, 0.225, 0.15] if use_emp else [0.3, 0.2, 0.2, 0.2, 0.1]
    else:
        S = len(scenarios)
        raw_w = [float(sc['weight']) if isinstance(sc.get('weight'), (int, float)) and sc['weight'] > 0 else 1.0 / S for sc in scenarios]; ws = sum(raw_w)
        norm_w_list = [w / ws for w in raw_w]; sc_names = [sc['name'] for sc in scenarios]
    if np.any(out_err == 0):
        if c_paper_forecast:
            steps_i = int(c['forecastSteps'])
            emp_arr = np.array([[int(r[min(i, len(r) - 1)]) for i in range(steps_i)] for r in emp_p], dtype=np.int32) if use_emp else _DUMMY_I32
            fw_v, fs_v = (m0.get('flowWindowSeconds'), m0.get('flowSol'))
            has_fw = int(isinstance(fw_v, (int, float)) and (not isinstance(fw_v, bool)) and math.isfinite(fw_v) and (fw_v > 0))
            has_fs = int(isinstance(fs_v, (int, float)) and (not isinstance(fs_v, bool)) and math.isfinite(fs_v))
            reg_code = 1 if g['regime'] == 'UPTREND' else -1 if g['regime'] == 'DOWNTREND' else 0; vol_v = float(g['features'].get('volatility') or 0.02)
            sc_offsets, sc_lengths, off1 = (np.empty(5, dtype=np.int32), np.empty(5, dtype=np.int32), np.empty(5, dtype=np.int32))
            norm_w = np.empty(5, dtype=np.float64); max_ops = max(1024, 5 * steps_i * 64); all_ops_arr = np.empty((max_ops, 10), dtype=np.float64)
            n_total = _LIB.build_paper_ops_c(float(c['anchorPrice']), float(c['binStepBps']), lut.ctypes.data_as(p_f64), p0, float(s['lastTime']), float(fs_v) if has_fs else 0.0, has_fs, float(fw_v) if has_fw else 0.0, has_fw, float(c['forecastHorizonSeconds']), steps_i, float(c['feeBps']), float(c['protocolShare']), float(c['maxReferenceAge']), reg_code, vol_v, use_emp, emp_arr.ctypes.data_as(p_i32), pool_base_id, pool_len, pool_ext.ctypes.data_as(p_f64), int(max_ops), sc_offsets.ctypes.data_as(p_i32), sc_lengths.ctypes.data_as(p_i32), norm_w.ctypes.data_as(p_f64), off1.ctypes.data_as(p_i32), all_ops_arr.ctypes.data_as(p_f64))
            if n_total == -405:
                return [{'action': a, 'feasible': False, 'reason': 'SCENARIO_NUMERIC_INVALID'} for a in unique_plans]
            if n_total < 0:
                return None
            sc_step1 = _sc_s1_b
            if float(c['executionDelaySeconds']) > 0.0:
                t1 = float(s['lastTime']) + float(c['forecastHorizonSeconds']) / steps_i; exp1 = t1 + float(c['maxReferenceAge']); s1_cache = {}
                full_h = s['history']; min_keep_n = max(int(c['regimeLookback']), 64)
                hist_tail = [h for h in full_h if (t1 - (float(h['t']) if h.get('t') is not None else t1)) <= 1800.0]
                if len(hist_tail) < min_keep_n:
                    hist_tail = full_h[-min_keep_n:]
                for j in range(5):
                    o1 = int(off1[j]); px1 = float(all_ops_arr[sc_offsets[j], 2]); adm_tup = s1_cache.get(o1)
                    if adm_tup is None:
                        ref1 = {'valid': bool(has_depth), 'price': px1, 'depth': float(ed) if has_depth else 0.0, 'expiresAt': exp1}
                        m1 = {**m0, 't': t1, 'ref': ref1}
                        rg1 = classify_fn({'market': m1, 'lastTime': t1, 'history': [*hist_tail, m1], 'marks': s.get('marks', []), 'fills': s.get('fills', []), 'proxyMarkout': s.get('proxyMarkout'), 'lastRegime': s.get('lastRegime'), '_bleedBuckets': s.get('_bleedBuckets')}, c)
                        adm_tup = (1.0 if market_admission_fn(rg1) else 0.0, 1.0 if 'TOXIC_BID' in rg1['flags'] else 0.0, 1.0 if 'TOXIC_ASK' in rg1['flags'] else 0.0)
                        s1_cache[o1] = adm_tup
                    sc_step1[j] = (t1, px1, float(has_depth), exp1, float(has_depth), float(ed) if has_depth else 0.0, 1.0, adm_tup[0], adm_tup[1], adm_tup[2])
        else:
            pack = scenarios[0].get('_c_bundle')
            if pack is None or pack[0] != len(scenarios):
                sc_offsets, sc_lengths = (np.empty(S, dtype=np.int32), np.empty(S, dtype=np.int32)); flat_ops = []; cur_off = 0
                for j, sc in enumerate(scenarios):
                    c_ops = [(0.0, op[1], op[2], 1.0 if op[3] else 0.0, op[4], 0.0, 0.0, 0.0, 0.0, 0.0) if op[0] == 0 else (1.0, op[1], float(op[2]), op[3], op[4], op[5], op[6], op[7], 1.0 if op[8] else 0.0, 1.0 if op[9] else 0.0) for op in sc['_compiled']]
                    sc_offsets[j], sc_lengths[j] = (cur_off, len(c_ops)); flat_ops.extend(c_ops); cur_off += len(c_ops)
                all_ops_arr = np.array(flat_ops, dtype=np.float64) if flat_ops else np.zeros((1, 10), dtype=np.float64)
                pack = (S, sc_offsets, sc_lengths, all_ops_arr); scenarios[0]['_c_bundle'] = pack
            _, sc_offsets, sc_lengths, all_ops_arr = pack; sc_step1 = np.zeros((S, 10), dtype=np.float64)
            if float(c['executionDelaySeconds']) > 0.0:
                full_h = s['history']; min_keep_n = max(int(c['regimeLookback']), 64)
                for j, sc in enumerate(scenarios):
                    op0 = sc['_compiled'][0]; t1, px1, val1, exp1, ev1, ref1 = (op0[1], op0[2], op0[3], op0[4], op0[5], op0[6])
                    s1_reg = sc.get('_step1Regime')
                    if s1_reg is None:
                        m1_full = {**ev1, 'ref': ref1}
                        hist_tail = [h for h in full_h if (float(t1) - (float(h['t']) if h.get('t') is not None else float(t1))) <= 1800.0]
                        if len(hist_tail) < min_keep_n:
                            hist_tail = full_h[-min_keep_n:]
                        s1_reg = classify_fn({**s, 'market': m1_full, 'lastTime': t1, 'history': [*hist_tail, m1_full], '_bleedBuckets': s.get('_bleedBuckets')}, c)
                    ed1 = ev1.get('exitDepth')
                    hd1 = int(isinstance(ed1, (int, float)) and (not isinstance(ed1, bool)) and math.isfinite(ed1) and (ed1 >= 0.0))
                    sc_step1[j] = (t1, px1, 1.0 if val1 else 0.0, exp1, float(hd1), float(ed1) if hd1 else 0.0, 1.0 if ev1.get('paperTargetMode') is True else 0.0, 1.0 if market_admission_fn(s1_reg) else 0.0, 1.0 if 'TOXIC_BID' in s1_reg['flags'] else 0.0, 1.0 if 'TOXIC_ASK' in s1_reg['flags'] else 0.0)
            norm_w = np.array(norm_w_list, dtype=np.float64)
        m0_s[:] = (float(m0['t']), p0, float(m0['ref']['expiresAt']), hold_x, hold_y, base)
        _LIB.eval_scenarios_batch(K, S, out_err.ctypes.data_as(p_i32), atypes.ctypes.data_as(p_i32), plan_params.ctypes.data_as(p_f64), wb_all.ctypes.data_as(p_f64), wa_all.ctypes.data_as(p_f64), s_scalars.ctypes.data_as(p_f64), n_sbins, sb_ids.ctypes.data_as(p_i32), sb_xy_liq.ctypes.data_as(p_f64), m0_s.ctypes.data_as(p_f64), out_st0.ctypes.data_as(p_f64), out_nbins.ctypes.data_as(p_i32), out_bins.ctypes.data_as(p_f64), has_pb, pool_base_id, pool_len, pool_ext.ctypes.data_as(p_f64), sc_step1.ctypes.data_as(p_f64), sc_offsets.ctypes.data_as(p_i32), sc_lengths.ctypes.data_as(p_i32), all_ops_arr.ctypes.data_as(p_f64), norm_w.ctypes.data_as(p_f64), cfg_arr.ctypes.data_as(p_f64), lut.ctypes.data_as(p_f64), out_scen.ctypes.data_as(p_f64), out_scores.ctypes.data_as(p_f64))
    for k, orig_idx in enumerate(batch_indices):
        act = unique_plans[orig_idx]; ec = int(out_err[k])
        if ec != 0:
            results[orig_idx] = {'action': act, 'feasible': False, 'reason': custom_err[k] if ec == 999 else _decode_err(ec)}; continue
        sv = out_scores[k]
        if not all((math.isfinite(float(sv[m])) for m in range(8))):
            results[orig_idx] = {'action': act, 'feasible': False, 'reason': 'SCENARIO_NUMERIC_INVALID'}; continue
        if compact_candidates:
            if n_sbins > 0 and not all((math.isfinite(float(out_scen[k, j, 1])) for j in range(S))):
                results[orig_idx] = {'action': act, 'feasible': False, 'reason': 'SCENARIO_NUMERIC_INVALID'}; continue
            sc_rows = [{'name': sc_names[j], 'pnl': float(out_scen[k, j, 1]), 'weight': norm_w_list[j]} for j in range(S)] if n_sbins > 0 else ()
            results[orig_idx] = {'action': act, 'feasible': True, 'utility': float(sv[0]), 'expectedFee': float(sv[3]), 'scenarios': sc_rows, '_c_idx': k, '_c_nbins': int(out_nbins[k]), '_c_bins': out_bins[k, :int(out_nbins[k])].copy()}
            continue
        rk, nb, bk = (out_risk[k], int(out_nbins[k]), out_bins[k])
        if not np.all(np.isfinite(rk)) or not np.all(np.isfinite(out_scen[k, :S, :])) or (nb > 0 and not np.all(np.isfinite(bk[:nb]))):
            results[orig_idx] = {'action': act, 'feasible': False, 'reason': 'SCENARIO_NUMERIC_INVALID'}; continue
        ex = {'status': 'PROXY_ONLY', 'capacitySol': float(ed), 'currentInventoryMeme': float(rk[6]), 'prospectiveInventoryMeme': float(rk[1]), 'currentNotionalSol': float(rk[6]) * p0, 'prospectiveNotionalSol': float(rk[1]) * p0, 'currentHeadroomSol': float(ed) - float(rk[6]) * p0, 'prospectiveHeadroomSol': float(rk[8])} if int(rk[9]) else {'status': 'UNAVAILABLE', 'capacitySol': None, 'currentHeadroomSol': None, 'prospectiveHeadroomSol': None}
        results[orig_idx] = {'action': act, 'feasible': True, 'utility': float(sv[0]), 'expectedPnl': float(sv[1]), 'expectedAlpha': float(sv[2]), 'expectedFee': float(sv[3]), 'expectedOperationCost': float(sv[4]), 'cvar': float(sv[5]), 'alphaCvar': float(sv[6]), 'terminalCvar': float(sv[7]), 'allocation': [{'id': int(bk[i, 0]), 'x': float(bk[i, 1]), 'y': float(bk[i, 2]), 'liquidity': float(bk[i, 3])} for i in range(nb)], 'scenarios': [{'name': sc_names[j], 'incrementalAlpha': float(out_scen[k, j, 0]), 'pnl': float(out_scen[k, j, 1]), 'loss': float(out_scen[k, j, 2]), 'alphaLoss': float(out_scen[k, j, 3]), 'terminalLoss': float(out_scen[k, j, 4]), 'ratio': float(out_scen[k, j, 5]), 'fee': float(out_scen[k, j, 6]), 'cost': float(out_scen[k, j, 7]), 'weight': norm_w_list[j]} for j in range(S)], 'risk': {'bid': float(rk[0]), 'postX': float(rk[1]), 'postY': float(rk[2]), 'worstRatio': float(rk[3]), 'stressLoss': float(rk[4]), 'stressedValue': float(rk[5]), 'exitExposure': ex, 'violations': []}}
    return results
