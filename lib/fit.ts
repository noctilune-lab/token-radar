// Small statistics kit for the radar: seeded PRNG, robust (Huber) regression, ridge logistic regression, AUC, quantiles.
// Node 22, standard library only. Everything is deterministic: the only randomness is mulberry32 with a seed stated by the caller.

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded Fisher-Yates permutation of 0..n-1. */
export function permutation(n: number, rnd: () => number): number[] {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = a[i]!;
    a[i] = a[j]!;
    a[j] = t;
  }
  return a;
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return NaN;
  return n % 2 === 1 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
}

/** Linear-interpolated quantile of an unsorted list, q in 0..1. */
export function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  if (s.length === 0) return NaN;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

export const rmse = (errs: number[]): number => Math.sqrt(errs.reduce((a, e) => a + e * e, 0) / Math.max(1, errs.length));

/** Gaussian elimination with partial pivoting; A is square. */
export function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]!]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    const tmp = M[c]!;
    M[c] = M[p]!;
    M[p] = tmp;
    const d = M[c]![c]!;
    if (Math.abs(d) < 1e-12) continue;
    for (let r = c + 1; r < n; r++) {
      const f = M[r]![c]! / d;
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r]![k] = M[r]![k]! - f * M[c]![k]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let k = r + 1; k < n; k++) s -= M[r]![k]! * x[k]!;
    const d = M[r]![r]!;
    x[r] = Math.abs(d) < 1e-12 ? 0 : s / d;
  }
  return x;
}

/** Weighted least squares; column 0 of X is the intercept and is not penalised. */
export function wls(X: number[][], y: number[], w: number[], ridge = 1e-8): number[] {
  const p = X[0]!.length;
  const A = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const b = new Array<number>(p).fill(0);
  for (let i = 0; i < X.length; i++) {
    const xi = X[i]!;
    const wi = w[i]!;
    for (let a = 0; a < p; a++) {
      b[a] = b[a]! + wi * xi[a]! * y[i]!;
      for (let c = 0; c < p; c++) A[a]![c] = A[a]![c]! + wi * xi[a]! * xi[c]!;
    }
  }
  for (let a = 1; a < p; a++) A[a]![a] = A[a]![a]! + ridge;
  return solve(A, b);
}

export const HUBER_C = 1.345;

/** Huber regression by iteratively reweighted least squares, scale = 1.4826 x MAD of the residuals. */
export function huber(X: number[][], y: number[], iters = 30): { beta: number[]; resid: number[]; scale: number } {
  const n = y.length;
  let w = new Array<number>(n).fill(1);
  let beta = wls(X, y, w);
  let scale = 1;
  let resid = y.map(() => 0);
  for (let it = 0; it < iters; it++) {
    resid = y.map((v, i) => v - X[i]!.reduce((a, x, k) => a + x * beta[k]!, 0));
    scale = Math.max(1e-6, 1.4826 * median(resid.map((r) => Math.abs(r))));
    w = resid.map((r) => (Math.abs(r) <= HUBER_C * scale ? 1 : (HUBER_C * scale) / Math.abs(r)));
    const next = wls(X, y, w);
    const delta = next.reduce((a, v, k) => Math.max(a, Math.abs(v - beta[k]!)), 0);
    beta = next;
    if (delta < 1e-9) break;
  }
  resid = y.map((v, i) => v - X[i]!.reduce((a, x, k) => a + x * beta[k]!, 0));
  return { beta, resid, scale };
}

export const sigmoid = (z: number): number => 1 / (1 + Math.exp(-Math.max(-35, Math.min(35, z))));

/** Ridge logistic regression by Newton steps; column 0 is the unpenalised intercept. Optional per-row sample weights sw (default 1). */
export function logit(X: number[][], y: number[], ridge = 1, iters = 40, sw?: number[]): number[] {
  const p = X[0]!.length;
  let beta = new Array<number>(p).fill(0);
  for (let it = 0; it < iters; it++) {
    const g = new Array<number>(p).fill(0);
    const H = Array.from({ length: p }, () => new Array<number>(p).fill(0));
    for (let i = 0; i < X.length; i++) {
      const xi = X[i]!;
      const pr = sigmoid(xi.reduce((a, x, k) => a + x * beta[k]!, 0));
      const sc = sw === undefined ? 1 : sw[i]!;
      const wi = Math.max(pr * (1 - pr), 1e-9) * sc;
      for (let a = 0; a < p; a++) {
        g[a] = g[a]! + xi[a]! * (y[i]! - pr) * sc;
        for (let c = 0; c < p; c++) H[a]![c] = H[a]![c]! + wi * xi[a]! * xi[c]!;
      }
    }
    for (let a = 1; a < p; a++) {
      g[a] = g[a]! - ridge * beta[a]!;
      H[a]![a] = H[a]![a]! + ridge;
    }
    const step = solve(H, g);
    beta = beta.map((v, k) => v + step[k]!);
    if (step.reduce((a, v) => Math.max(a, Math.abs(v)), 0) < 1e-8) break;
  }
  return beta;
}

export const brier = (p: number[], y: number[]): number => p.reduce((a, v, i) => a + (v - y[i]!) ** 2, 0) / Math.max(1, p.length);

/** Area under the ROC curve (Mann-Whitney, ties count half). */
export function auc(p: number[], y: number[]): number {
  const idx = p.map((_, i) => i).sort((a, b) => p[a]! - p[b]!);
  const ranks = new Array<number>(p.length).fill(0);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && p[idx[j + 1]!] === p[idx[i]!]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k]!] = r;
    i = j + 1;
  }
  let pos = 0;
  let sum = 0;
  for (let i = 0; i < y.length; i++) if (y[i] === 1) { pos++; sum += ranks[i]!; }
  const neg = y.length - pos;
  if (pos === 0 || neg === 0) return NaN;
  return (sum - (pos * (pos + 1)) / 2) / (pos * neg);
}
