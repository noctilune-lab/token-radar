// Round-6 value-model candidates (partial pooling, kNN blend, ridge on log market cap), tested under the same gate as every term:
// a candidate replaces size + age only if BOTH 2-fold RMSEs fall below the kept model's. Everything is deterministic (same folds, same split).

import { median, rmse, wls } from './fit.ts';
import { fitValue, predictValue } from './valuefit.ts';
import type { CvResult, Feat, TermRow } from './valuefit.ts';

const LOG_FLOOR = Math.log10(0.02);
const LOG_CAP = Math.log10(25);
const clamp = (v: number): number => Math.min(LOG_CAP, Math.max(LOG_FLOOR, v));
type Fitter = (train: Feat[]) => (f: Feat) => number;
const KEPT: ('size' | 'age')[] = ['size', 'age'];

export const POOL_K = 5;
export const KNN_KS = [5, 10];
export const KNN_WEIGHTS = [0, 0.25, 0.5, 0.75, 1];
export const RIDGE_LAMBDAS = [0.1, 0.3, 1, 3, 10, 30, 100];

/** A. Partial pooling: each category gets an intercept and a size slope fitted to the residuals of the global size + age curve, shrunk by w = n / (n + k). */
const pooled: Fitter = (tr) => {
  const g = fitValue(tr, KEPT);
  const by = new Map<string, number[]>();
  tr.forEach((f, i) => (by.get(f.cat) ?? by.set(f.cat, []).get(f.cat)!).push(i));
  const off = new Map<string, { a: number; b: number; w: number }>();
  for (const [c, idx] of [...by.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    const nc = idx.length;
    const r = idx.map((i) => g.resid[i]!);
    const w = nc / (nc + POOL_K);
    if (nc >= 4) {
      const sol = wls(idx.map((i) => [1, tr[i]!.size]), r, r.map(() => 1), 1.0);
      off.set(c, { a: sol[0]!, b: sol[1]!, w });
    } else off.set(c, { a: median(r), b: 0, w });
  }
  return (x) => {
    const o = off.get(x.cat);
    return clamp(predictValue(g, x).lin + (o ? o.w * (o.a + o.b * x.size) : 0));
  };
};

/** B. kNN blend: mean log multiple of the k nearest comps in standardised (log TVL, log age) space, blended with the curve; k and the weight are chosen by leave-one-out inside the training set. */
function knnFit(tr: Feat[], kk: number): (x: Feat) => number {
  const cols: ('size' | 'age')[] = ['size', 'age'];
  const ms = cols.map((c) => tr.reduce((a, f) => a + f[c], 0) / tr.length);
  const ss = cols.map((c, j) => Math.sqrt(tr.reduce((a, f) => a + (f[c] - ms[j]!) ** 2, 0) / tr.length) || 1);
  const z = (f: Feat): number[] => cols.map((c, j) => (f[c] - ms[j]!) / ss[j]!);
  const Z = tr.map(z);
  return (x) => {
    const zx = z(x);
    const d = Z.map((q, i) => [(q[0]! - zx[0]!) ** 2 + (q[1]! - zx[1]!) ** 2, i] as [number, number]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, kk);
    return d.reduce((a, [, i]) => a + tr[i]!.y, 0) / d.length;
  };
}
const knnBlend: Fitter = (tr) => {
  const inner = tr.map((_, i) => {
    const t2 = tr.filter((_, j) => j !== i);
    return { c: predictValue(fitValue(t2, KEPT), tr[i]!).log10, ks: KNN_KS.map((kk) => knnFit(t2, kk)(tr[i]!)) };
  });
  let best = { e: Infinity, ki: 0, w: 0 };
  KNN_KS.forEach((_, ki) => KNN_WEIGHTS.forEach((w) => {
    const e = rmse(inner.map((v, i) => (1 - w) * v.c + w * v.ks[ki]! - tr[i]!.y));
    if (e < best.e - 1e-12) best = { e, ki, w };
  }));
  const g = fitValue(tr, KEPT);
  const kn = knnFit(tr, KNN_KS[best.ki]!);
  return (x) => clamp((1 - best.w) * predictValue(g, x).lin + best.w * kn(x));
};

/** C. Ridge on log10 market cap directly: log TVL, log age and category one-hots (standardised), penalty chosen by leave-one-out inside the training set. */
function ridgeFit(tr: Feat[], lam: number): (x: Feat) => number {
  const cats = [...new Set(tr.map((f) => f.cat))].sort();
  const cols = (f: Feat): number[] => [f.size, f.age, ...cats.map((c) => (f.cat === c ? 1 : 0))];
  const X0 = tr.map(cols);
  const p = X0[0]!.length;
  const m = Array.from({ length: p }, (_, j) => X0.reduce((a, r) => a + r[j]!, 0) / X0.length);
  const s = Array.from({ length: p }, (_, j) => Math.sqrt(X0.reduce((a, r) => a + (r[j]! - m[j]!) ** 2, 0) / X0.length) || 1);
  const Xs = X0.map((r) => [1, ...r.map((v, j) => (v - m[j]!) / s[j]!)]);
  const y = tr.map((f) => f.y + f.size + 8);
  const beta = wls(Xs, y, y.map(() => 1), lam);
  return (x) => clamp(beta[0]! + cols(x).reduce((a, v, j) => a + (beta[j + 1]! * (v - m[j]!)) / s[j]!, 0) - (x.size + 8));
}
const ridgeMcap: Fitter = (tr) => {
  let best = { e: Infinity, lam: 1 };
  for (const lam of RIDGE_LAMBDAS) {
    const e = rmse(tr.map((_, i) => ridgeFit(tr.filter((_, j) => j !== i), lam)(tr[i]!) - tr[i]!.y));
    if (e < best.e - 1e-12) best = { e, lam };
  }
  return ridgeFit(tr, best.lam);
};

function cvGeneric(comps: Feat[], fit: Fitter, folds: number[]): CvResult {
  const n = comps.length;
  const all = Array.from({ length: n }, (_, i) => i);
  const hold = (trainIdx: number[], testIdx: number[]): number[] => {
    const p = fit(trainIdx.map((i) => comps[i]!));
    return testIdx.map((i) => p(comps[i]!) - comps[i]!.y);
  };
  const e1 = hold(all.filter((i) => folds[i] === 1), all.filter((i) => folds[i] === 0));
  const e2 = hold(all.filter((i) => folds[i] === 0), all.filter((i) => folds[i] === 1));
  const loo = all.map((i) => hold(all.filter((j) => j !== i), [i])[0]!);
  const dated = all.filter((i) => comps[i]!.listed_at !== null).sort((a, b) => (comps[a]!.listed_at! < comps[b]!.listed_at! ? -1 : comps[a]!.listed_at! > comps[b]!.listed_at! ? 1 : a - b));
  const cut = Math.floor(dated.length * 0.7);
  const wf = hold(dated.slice(0, cut), dated.slice(cut));
  const miss = (errs: number[]): number => 10 ** median(errs.map(Math.abs));
  return { f1: rmse(e1), f2: rmse(e2), loo: rmse(loo), loo_miss: miss(loo), wf: rmse(wf), wf_miss: miss(wf), loo_pred: loo.map((e, i) => comps[i]!.y + e) };
}

export const VALUE_CANDIDATES: { id: string; label: string; fit: Fitter }[] = [
  { id: 'cand_pool', label: `Candidate A: partial pooling (category size curves, k=${POOL_K})`, fit: pooled },
  { id: 'cand_knn', label: 'Candidate B: kNN blend (k, weight by CV)', fit: knnBlend },
  { id: 'cand_ridge', label: 'Candidate C: ridge on log mcap (+category, penalty by CV)', fit: ridgeMcap },
];

/** Candidate rows against the kept model's folds. A candidate that passes the gate is NOT wired into the pipeline: stop rather than mislabel it. */
export function validateCandidates(comps: Feat[], folds: number[], kept: CvResult): TermRow[] {
  return VALUE_CANDIDATES.map((c) => {
    const cv = cvGeneric(comps, c.fit, folds);
    if (cv.f1 < kept.f1 && cv.f2 < kept.f2) throw new Error(`value candidate ${c.id} passes the gate but is not wired into the fit; wire it before building`);
    return { id: c.id, label: c.label, status: 'not kept' as const, cv, d_f1: cv.f1 - kept.f1, d_f2: cv.f2 - kept.f2 };
  });
}
