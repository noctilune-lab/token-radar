// Fitted value model, held-out validation, token-odds model and bootstrap bands for the radar.
// Everything is computed from the snapshot by this code. Deterministic: fixed seeds, no clock, no network.

import { auc, brier, huber, logit, median, mulberry32, permutation, quantile, rmse, sigmoid } from './fit.ts';

const DAY_MS = 86_400_000;
const LOG_FLOOR = Math.log10(0.02);
const LOG_CAP = Math.log10(25);
const clampLog = (v: number): number => Math.min(LOG_CAP, Math.max(LOG_FLOOR, v));

export interface ProtoLike {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
}

export function daysBetween(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

// ---------------------------------------------------------------------------------------------
// Value model: log10(mcap / TVL) of priced comps
// ---------------------------------------------------------------------------------------------

export type VTerm = 'size' | 'category' | 'growth' | 'age' | 'chains' | 'placebo';
export const VALUE_TERM_ORDER: VTerm[] = ['size', 'category', 'growth', 'age', 'chains', 'placebo'];
export const VALUE_TERM_LABEL: Record<VTerm, string> = {
  size: 'Size curve (log TVL)',
  category: 'Category blend',
  growth: '7-day TVL growth',
  age: 'Age since tracked (log days)',
  chains: 'Chain count (log)',
  placebo: 'Placebo: name length',
};
export const SHRINK_K = 5;
export const AGE_CAP_DAYS = 1460;
export const UNKNOWN_AGE_DAYS = 365;
export const SEEDS = { value_folds: 20261114, odds_folds: 20261115, bootstrap: 20261116, coverage: 20261117 };

export interface Feat {
  slug: string;
  size: number; // log10 tvl minus 8
  growth: number; // clamp(change_7d, -50, 100) / 100, 0 when unreported
  age: number; // ln(1 + days) minus 6, days capped at 1460, 365 when unknown
  chains: number; // ln(chain count)
  placebo: number; // (name length - 12) / 10
  cat: string;
  age_days: number | null;
  listed_at: string | null;
  y: number; // log10(mcap / tvl) for comps, NaN otherwise
}

/** ageImpute = median ln(1 + days) of the dated comps, used only when a protocol has no listed_at. */
export function mkFeat(p: ProtoLike, asOf: string, ageImpute = Math.log1p(UNKNOWN_AGE_DAYS)): Feat {
  const age = daysBetween(asOf, p.listed_at);
  const g = p.change_7d === null ? 0 : Math.min(100, Math.max(-50, p.change_7d)) / 100;
  return {
    slug: p.slug,
    size: Math.log10(Math.max(1, p.tvl_usd)) - 8,
    growth: g,
    age: (age === null ? ageImpute : Math.log1p(Math.min(AGE_CAP_DAYS, age))) - 6,
    chains: Math.log(Math.max(1, p.chains.length)),
    placebo: (p.name.length - 12) / 10,
    cat: p.category ?? '(none)',
    age_days: age,
    listed_at: p.listed_at,
    y: p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 ? Math.log10(p.mcap_usd / p.tvl_usd) : NaN,
  };
}

const LIN_COLS: Exclude<VTerm, 'category'>[] = ['size', 'growth', 'age', 'chains', 'placebo'];
const LIN_COEF_NAME: Record<string, string> = { size: 'size_per_log10_tvl', growth: 'growth_per_100pct', age: 'age_per_ln_day', chains: 'chains_per_ln_count', placebo: 'placebo_per_10_chars' };

export interface VFit {
  cols: Exclude<VTerm, 'category'>[];
  beta: number[]; // intercept first
  hasCat: boolean;
  catOff: Map<string, { n: number; med: number }>;
  scale: number;
  resid: number[];
}

export function fitValue(comps: Feat[], terms: VTerm[], k = SHRINK_K): VFit {
  const cols = LIN_COLS.filter((c) => terms.includes(c));
  const X = comps.map((f) => [1, ...cols.map((c) => f[c])]);
  const y = comps.map((f) => f.y);
  const h = huber(X, y);
  const catOff = new Map<string, { n: number; med: number }>();
  const hasCat = terms.includes('category');
  if (hasCat) {
    const by = new Map<string, number[]>();
    comps.forEach((f, i) => (by.get(f.cat) ?? by.set(f.cat, []).get(f.cat)!).push(h.resid[i]!));
    for (const [c, rs] of [...by.entries()].sort()) catOff.set(c, { n: rs.length, med: median(rs) });
  }
  void k;
  return { cols, beta: h.beta, hasCat, catOff, scale: h.scale, resid: h.resid };
}

export interface VPred {
  lin: number;
  cat_n: number;
  cat_w: number;
  cat_off: number;
  log10: number; // clamped log10 multiple
}

export function predictValue(fit: VFit, f: Feat, k = SHRINK_K): VPred {
  let lin = fit.beta[0]!;
  fit.cols.forEach((c, i) => (lin += fit.beta[i + 1]! * f[c]));
  let n = 0;
  let w = 0;
  let off = 0;
  if (fit.hasCat) {
    const c = fit.catOff.get(f.cat);
    if (c !== undefined) {
      n = c.n;
      w = c.n / (c.n + k);
      off = w * c.med;
    }
  }
  return { lin, cat_n: n, cat_w: w, cat_off: off, log10: clampLog(lin + off) };
}

export interface CvResult {
  f1: number;
  f2: number;
  loo: number;
  loo_miss: number;
  wf: number;
  wf_miss: number;
  loo_pred: number[];
}

export function valueFolds(n: number): number[] {
  const perm = permutation(n, mulberry32(SEEDS.value_folds));
  const fold = new Array<number>(n).fill(0);
  perm.forEach((idx, pos) => (fold[idx] = pos % 2));
  return fold;
}

function holdout(comps: Feat[], terms: VTerm[], trainIdx: number[], testIdx: number[]): number[] {
  const fit = fitValue(trainIdx.map((i) => comps[i]!), terms);
  return testIdx.map((i) => predictValue(fit, comps[i]!).log10 - comps[i]!.y);
}

/** 2-fold, leave-one-out and walk-forward (fit on older listings, test on the newest 30% of dated ones). */
export function crossValidate(comps: Feat[], terms: VTerm[], folds: number[]): CvResult {
  const n = comps.length;
  const all = Array.from({ length: n }, (_, i) => i);
  const e1 = holdout(comps, terms, all.filter((i) => folds[i] === 1), all.filter((i) => folds[i] === 0));
  const e2 = holdout(comps, terms, all.filter((i) => folds[i] === 0), all.filter((i) => folds[i] === 1));
  const loo = all.map((i) => holdout(comps, terms, all.filter((j) => j !== i), [i])[0]!);
  const dated = all.filter((i) => comps[i]!.listed_at !== null).sort((a, b) => (comps[a]!.listed_at! < comps[b]!.listed_at! ? -1 : comps[a]!.listed_at! > comps[b]!.listed_at! ? 1 : a - b));
  const cut = Math.floor(dated.length * 0.7);
  const test = dated.slice(cut);
  const wf = holdout(comps, terms, dated.slice(0, cut), test);
  const med = (errs: number[]): number => 10 ** median(errs.map(Math.abs));
  return { f1: rmse(e1), f2: rmse(e2), loo: rmse(loo), loo_miss: med(loo), wf: rmse(wf), wf_miss: med(wf), loo_pred: loo.map((e, i) => comps[i]!.y + e) };
}

export interface TermRow {
  id: string;
  label: string;
  status: 'baseline' | 'kept' | 'not kept' | 'rejected' | 'excluded';
  cv: CvResult;
  d_f1: number;
  d_f2: number;
}

export interface ValueValidation {
  rows: TermRow[];
  kept: VTerm[];
  placebo_rejected: boolean;
  final: CvResult;
}

/** Forward selection in a fixed order: a term is kept only if it lowers held-out RMSE on BOTH folds. */
export function validateValue(comps: Feat[]): ValueValidation {
  const folds = valueFolds(comps.length);
  const base = crossValidate(comps, [], folds);
  const rows: TermRow[] = [{ id: 'global', label: 'Global median only (baseline)', status: 'baseline', cv: base, d_f1: 0, d_f2: 0 }];
  let kept: VTerm[] = [];
  let cur = base;
  for (const t of VALUE_TERM_ORDER) {
    const cv = crossValidate(comps, [...kept, t], folds);
    const ok = cv.f1 < cur.f1 && cv.f2 < cur.f2;
    rows.push({ id: t, label: VALUE_TERM_LABEL[t], status: ok ? 'kept' : t === 'placebo' ? 'rejected' : 'not kept', cv, d_f1: cv.f1 - cur.f1, d_f2: cv.f2 - cur.f2 });
    if (ok) {
      kept = [...kept, t];
      cur = cv;
    }
  }
  return { rows, kept, placebo_rejected: !kept.includes('placebo'), final: cur };
}

export function coefficients(fit: VFit): Record<string, number> {
  const o: Record<string, number> = { intercept: fit.beta[0]! };
  fit.cols.forEach((c, i) => (o[LIN_COEF_NAME[c]!] = fit.beta[i + 1]!));
  return o;
}

// ---------------------------------------------------------------------------------------------
// Bootstrap bands
// ---------------------------------------------------------------------------------------------

export interface BootResult {
  logm: number[][]; // [resample][row] refit log10 multiple
  noisy: number[][]; // [resample][row] predictive log10 multiple (refit + one resampled residual)
}

export function bootstrap(comps: Feat[], terms: VTerm[], rows: Feat[], B: number, seed: number): BootResult {
  const rnd = mulberry32(seed);
  const logm: number[][] = [];
  const noisy: number[][] = [];
  for (let b = 0; b < B; b++) {
    const sample: Feat[] = [];
    for (let i = 0; i < comps.length; i++) sample.push(comps[Math.floor(rnd() * comps.length)]!);
    const fit = fitValue(sample, terms);
    const lm = rows.map((f) => predictValue(fit, f).log10);
    logm.push(lm);
    noisy.push(lm.map((v) => clampLog(v + fit.resid[Math.floor(rnd() * fit.resid.length)]!)));
  }
  return { logm, noisy };
}

export interface Coverage {
  band: string;
  basis: 'leave-one-out' | 'walk-forward';
  stated: number;
  measured: number;
  n: number;
}

/** Share of held-out comps whose log10 multiple falls inside the predictive band from B bootstrap refits of the training comps. */
function bandHits(train: Feat[], test: Feat[], terms: VTerm[], B: number, rnd: () => number): { in50: number; in80: number } {
  let in50 = 0;
  let in80 = 0;
  for (const t of test) {
    const draws: number[] = [];
    for (let b = 0; b < B; b++) {
      const sample: Feat[] = [];
      for (let k = 0; k < train.length; k++) sample.push(train[Math.floor(rnd() * train.length)]!);
      const fit = fitValue(sample, terms);
      draws.push(clampLog(predictValue(fit, t).log10 + fit.resid[Math.floor(rnd() * fit.resid.length)]!));
    }
    if (t.y >= quantile(draws, 0.25) && t.y <= quantile(draws, 0.75)) in50++;
    if (t.y >= quantile(draws, 0.1) && t.y <= quantile(draws, 0.9)) in80++;
  }
  return { in50, in80 };
}

/** Coverage of the stated bands on held-out comps: leave-one-out (every comp scored by a refit that never saw it) and walk-forward (fit on the oldest 70% by listed_at, score the newest 30%). */
export function bandCoverage(comps: Feat[], terms: VTerm[], B: number, seed: number): Coverage[] {
  const rnd = mulberry32(seed);
  let in50 = 0;
  let in80 = 0;
  for (let i = 0; i < comps.length; i++) {
    const h = bandHits(comps.filter((_, j) => j !== i), [comps[i]!], terms, B, rnd);
    in50 += h.in50;
    in80 += h.in80;
  }
  const n = comps.length;
  const dated = comps.filter((c) => c.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const cut = Math.floor(dated.length * 0.7);
  const w = bandHits(dated.slice(0, cut), dated.slice(cut), terms, B, rnd);
  const m = dated.length - cut;
  return [
    { band: 'P25-P75', basis: 'leave-one-out', stated: 0.5, measured: in50 / n, n },
    { band: 'P10-P90', basis: 'leave-one-out', stated: 0.8, measured: in80 / n, n },
    { band: 'P25-P75', basis: 'walk-forward', stated: 0.5, measured: w.in50 / m, n: m },
    { band: 'P10-P90', basis: 'walk-forward', stated: 0.8, measured: w.in80 / m, n: m },
  ];
}

// ---------------------------------------------------------------------------------------------
// Token odds: ridge logistic regression for "records a token" on the peer training set
// ---------------------------------------------------------------------------------------------

export type OTerm = 'age' | 'tvl' | 'growth' | 'category' | 'chains' | 'family' | 'placebo' | 'era';
export const ODDS_TERM_ORDER: OTerm[] = ['age', 'tvl', 'growth', 'category', 'chains', 'family', 'placebo'];
export const ODDS_TERM_LABEL: Record<OTerm, string> = {
  age: 'No-token age (log days since listed)',
  tvl: 'Log TVL',
  growth: '7-day TVL growth',
  category: 'Category (shrunk leave-one-out rate)',
  chains: 'Chain count (log)',
  family: 'Off-list proxy: name family has a token',
  placebo: 'Placebo: name length',
  era: 'Era base rate (listing-year token rate)',
};
/** Terms that are tested and reported but never enter the final model, with the reason printed on the page. */
export const ODDS_EXCLUDED: Partial<Record<OTerm, string>> = {
  family: 'reads other listings\' token records for the same name family: it correlates with the label itself on the peer set (leaks it), and on pre-token board rows it points the wrong way; excluded on principle',
};
export const ODDS_RIDGE = 1;
export const RECENCY_HALF_LIFE_DAYS = 180;
export const ODDS_TE_M = 5;
export const FAMILY_MIN_CHARS = 4;

/** Name family key: first alphanumeric word of the name, lower case; null when shorter than FAMILY_MIN_CHARS. */
export function familyKey(name: string): string | null {
  const w = (name.toLowerCase().match(/[a-z0-9]+/) ?? [''])[0]!;
  return w.length >= FAMILY_MIN_CHARS ? w : null;
}

export interface OFeat {
  slug: string;
  age: number; // ln(1 + days since listed_at); NaN only for board rows with no listed_at (they get the peer median)
  tvl: number; // log10 tvl
  growth: number; // clamp(change_7d, -50, 100) / 100, 0 when unreported
  cat: string;
  chains: number;
  placebo: number;
  fam: string | null;
  listed_at: string | null;
  y: number; // 1 when a token is recorded
}

export function mkOFeat(p: ProtoLike & { gecko_id: string | null; symbol: string | null }, asOf: string): OFeat {
  const age = daysBetween(asOf, p.listed_at);
  return {
    slug: p.slug,
    age: age === null ? NaN : Math.log1p(age),
    tvl: Math.log10(Math.max(1, p.tvl_usd)),
    growth: p.change_7d === null ? 0 : Math.min(100, Math.max(-50, p.change_7d)) / 100,
    cat: p.category ?? '(none)',
    chains: Math.log(Math.max(1, p.chains.length)),
    placebo: p.name.length,
    fam: familyKey(p.name),
    listed_at: p.listed_at,
    y: p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null ? 1 : 0,
  };
}

export interface ODesign {
  Xtr: number[][];
  Xte: number[][];
  names: string[];
  means: number[];
  sds: number[];
  cont: string[];
  age_impute: number;
  p0: number;
  te: Map<string, { n: number; pos: number }>;
}

const logitOf = (p: number): number => Math.log(p / (1 - p));

export function oddsDesign(train: OFeat[], test: OFeat[], terms: OTerm[]): ODesign {
  const p0 = train.reduce((a, f) => a + f.y, 0) / train.length;
  const ageImpute = median(train.filter((f) => !Number.isNaN(f.age)).map((f) => f.age));
  const te = new Map<string, { n: number; pos: number }>();
  const fam = new Map<string, number>(); // family key -> tokens recorded among training protocols of that family
  const era = new Map<string, { n: number; pos: number }>(); // listing year -> training protocols and token records
  for (const f of train) {
    if (f.listed_at !== null) {
      const e = era.get(f.listed_at.slice(0, 4)) ?? era.set(f.listed_at.slice(0, 4), { n: 0, pos: 0 }).get(f.listed_at.slice(0, 4))!;
      e.n++;
      e.pos += f.y;
    }
    const c = te.get(f.cat) ?? te.set(f.cat, { n: 0, pos: 0 }).get(f.cat)!;
    c.n++;
    c.pos += f.y;
    if (f.fam !== null) fam.set(f.fam, (fam.get(f.fam) ?? 0) + f.y);
  }
  const enc = (cat: string, self: number | null): number => {
    const c = te.get(cat) ?? { n: 0, pos: 0 };
    const n = c.n - (self === null ? 0 : 1);
    const pos = c.pos - (self === null ? 0 : self);
    return logitOf((pos + ODDS_TE_M * p0) / (n + ODDS_TE_M));
  };
  const encEra = (f: OFeat, self: number | null): number => {
    const e = f.listed_at === null ? { n: 0, pos: 0 } : era.get(f.listed_at.slice(0, 4)) ?? { n: 0, pos: 0 };
    const n = e.n - (self === null || f.listed_at === null ? 0 : 1);
    const pos = e.pos - (self === null || f.listed_at === null ? 0 : self);
    return logitOf((pos + ODDS_TE_M * p0) / (n + ODDS_TE_M));
  };
  const famFlag = (f: OFeat, self: number | null): number => (f.fam !== null && (fam.get(f.fam) ?? 0) - (self ?? 0) > 0 ? 1 : 0);
  type Col = { name: string; tr: number[]; te: number[]; std: boolean };
  const cols: Col[] = [];
  const num = (name: string, fn: (f: OFeat) => number): void => {
    cols.push({ name, tr: train.map(fn), te: test.map(fn), std: true });
  };
  if (terms.includes('age')) num('age_ln_days', (f) => (Number.isNaN(f.age) ? ageImpute : f.age));
  if (terms.includes('tvl')) num('log10_tvl', (f) => f.tvl);
  if (terms.includes('growth')) num('growth_7d', (f) => f.growth);
  if (terms.includes('chains')) num('ln_chains', (f) => f.chains);
  if (terms.includes('placebo')) num('name_length', (f) => f.placebo);
  if (terms.includes('category')) cols.push({ name: 'category_rate_logit', tr: train.map((f) => enc(f.cat, f.y)), te: test.map((f) => enc(f.cat, null)), std: true });
  if (terms.includes('era')) cols.push({ name: 'era_rate_logit', tr: train.map((f) => encEra(f, f.y)), te: test.map((f) => encEra(f, null)), std: true });
  if (terms.includes('family')) cols.push({ name: 'family_has_token', tr: train.map((f) => famFlag(f, f.y)), te: test.map((f) => famFlag(f, null)), std: false });
  const means: number[] = [];
  const sds: number[] = [];
  const cont: string[] = [];
  for (const c of cols) {
    if (!c.std) continue;
    const m = c.tr.reduce((a, v) => a + v, 0) / c.tr.length;
    const sd = Math.sqrt(c.tr.reduce((a, v) => a + (v - m) ** 2, 0) / c.tr.length) || 1;
    means.push(m);
    sds.push(sd);
    cont.push(c.name);
    c.tr = c.tr.map((v) => (v - m) / sd);
    c.te = c.te.map((v) => (v - m) / sd);
  }
  return {
    Xtr: train.map((_, i) => [1, ...cols.map((c) => c.tr[i]!)]),
    Xte: test.map((_, i) => [1, ...cols.map((c) => c.te[i]!)]),
    names: ['intercept', ...cols.map((c) => c.name)],
    means,
    sds,
    cont,
    age_impute: ageImpute,
    p0,
    te,
  };
}

/** Recency weights: 0.5 ^ (days before the newest training listing / half-life), rescaled to mean 1 so the ridge penalty keeps its meaning. */
export function recencyWeights(train: OFeat[]): number[] {
  const ts = train.map((f) => (f.listed_at === null ? NaN : Date.parse(`${f.listed_at}T00:00:00Z`)));
  const ref = Math.max(...ts.filter((t) => !Number.isNaN(t)));
  const raw = ts.map((t) => (Number.isNaN(t) ? 1 : 0.5 ** ((ref - t) / DAY_MS / RECENCY_HALF_LIFE_DAYS)));
  const m = raw.reduce((a, v) => a + v, 0) / raw.length;
  return raw.map((v) => v / m);
}

function oddsHoldout(all: OFeat[], terms: OTerm[], trainIdx: number[], testIdx: number[], recency = false): { p: number[]; y: number[] } {
  const tr = trainIdx.map((i) => all[i]!);
  const te = testIdx.map((i) => all[i]!);
  const d = oddsDesign(tr, te, terms);
  const beta = logit(d.Xtr, tr.map((f) => f.y), ODDS_RIDGE, 40, recency ? recencyWeights(tr) : undefined);
  return { p: d.Xte.map((x) => sigmoid(x.reduce((a, v, k) => a + v * beta[k]!, 0))), y: te.map((f) => f.y) };
}

export interface OddsCv {
  b1: number;
  b2: number;
  auc1: number;
  auc2: number;
  auc_oof: number;
  wf_brier: number;
  wf_auc: number;
}

export function oddsCv(all: OFeat[], terms: OTerm[], folds: number[], wfSplit: { train: number[]; test: number[] }, recency = false): OddsCv {
  const idx = all.map((_, i) => i);
  const a = oddsHoldout(all, terms, idx.filter((i) => folds[i] === 1), idx.filter((i) => folds[i] === 0), recency);
  const b = oddsHoldout(all, terms, idx.filter((i) => folds[i] === 0), idx.filter((i) => folds[i] === 1), recency);
  const w = oddsHoldout(all, terms, wfSplit.train, wfSplit.test, recency);
  return { b1: brier(a.p, a.y), b2: brier(b.p, b.y), auc1: auc(a.p, a.y), auc2: auc(b.p, b.y), auc_oof: auc([...a.p, ...b.p], [...a.y, ...b.y]), wf_brier: brier(w.p, w.y), wf_auc: auc(w.p, w.y) };
}

export interface OddsTermRow {
  id: string;
  label: string;
  status: 'baseline' | 'kept' | 'not kept' | 'rejected' | 'excluded';
  cv: OddsCv;
}

export interface OddsFit {
  terms: OTerm[];
  beta: number[];
  design: ODesign;
  prob: number[]; // fitted probability for each training protocol, using the leave-one-out category and family encodings for its own row
  prob_extra: number[]; // probability for the extra rows (board rows outside the training set), full-sample encodings
}

export function fitOdds(train: OFeat[], terms: OTerm[], extra: OFeat[] = [], recency = false): OddsFit {
  const d = oddsDesign(train, extra, terms);
  const beta = logit(d.Xtr, train.map((f) => f.y), ODDS_RIDGE, 40, recency ? recencyWeights(train) : undefined);
  const pr = (X: number[][]): number[] => X.map((x) => sigmoid(x.reduce((a, v, k) => a + v * beta[k]!, 0)));
  return { terms, beta, design: d, prob: pr(d.Xtr), prob_extra: pr(d.Xte) };
}

export interface OddsValidation {
  rows: OddsTermRow[];
  kept: OTerm[];
  recency: boolean;
  placebo_rejected: boolean;
  n: number;
  base_rate: number;
  base_brier_wf: number;
  base_brier_folds: [number, number];
  final: OddsCv;
  wf_train: number;
  wf_test: number;
}

export function validateOdds(all: OFeat[]): OddsValidation {
  const rnd = mulberry32(SEEDS.odds_folds);
  const perm = permutation(all.length, rnd);
  const folds = new Array<number>(all.length).fill(0);
  perm.forEach((idx, pos) => (folds[idx] = pos % 2));
  const idx = all.map((_, i) => i);
  const dated = idx.filter((i) => all[i]!.listed_at !== null).sort((a, b) => (all[a]!.listed_at! < all[b]!.listed_at! ? -1 : all[a]!.listed_at! > all[b]!.listed_at! ? 1 : a - b));
  const cut = Math.floor(dated.length * 0.7);
  const split = { train: dated.slice(0, cut), test: dated.slice(cut) };
  const base = oddsCv(all, [], folds, split);
  const rows: OddsTermRow[] = [{ id: 'base', label: 'Base rate only (baseline)', status: 'baseline', cv: base }];
  let kept: OTerm[] = [];
  let cur = base;
  for (const t of ODDS_TERM_ORDER) {
    const cv = oddsCv(all, [...kept, t], folds, split);
    const ok = cv.b1 < cur.b1 && cv.b2 < cur.b2;
    const excluded = ODDS_EXCLUDED[t] !== undefined;
    rows.push({ id: t, label: ODDS_TERM_LABEL[t], status: excluded ? 'excluded' : ok ? 'kept' : t === 'placebo' ? 'rejected' : 'not kept', cv });
    if (ok && !excluded) {
      kept = [...kept, t];
      cur = cv;
    }
  }
  // v4 candidates, tested in this fixed order against the current final model. Gate: walk-forward Brier must fall AND neither 2-fold Brier may rise.
  let recency = false;
  const gate = (cv: OddsCv): boolean => cv.wf_brier < cur.wf_brier && cv.b1 <= cur.b1 && cv.b2 <= cur.b2;
  const rcv = oddsCv(all, kept, folds, split, true);
  const rok = gate(rcv);
  rows.push({ id: 'recency', label: `Recency weighting (half-life ${RECENCY_HALF_LIFE_DAYS} d on listed_at)`, status: rok ? 'kept' : 'not kept', cv: rcv });
  if (rok) { recency = true; cur = rcv; }
  const ecv = oddsCv(all, [...kept, 'era'], folds, split, recency);
  const eok = gate(ecv);
  rows.push({ id: 'era', label: ODDS_TERM_LABEL.era, status: eok ? 'kept' : 'not kept', cv: ecv });
  if (eok) { kept = [...kept, 'era']; cur = ecv; }
  const noGrowth = kept.filter((t) => t !== 'growth');
  const gcv = oddsCv(all, noGrowth, folds, split, recency);
  const gok = gate(gcv);
  rows.push({ id: 'nogrowth', label: 'Fewer terms: drop 7-day growth', status: gok ? 'kept' : 'not kept', cv: gcv });
  if (gok) { kept = noGrowth; cur = gcv; }
  const trainRate = split.train.reduce((a, i) => a + all[i]!.y, 0) / split.train.length;
  return {
    rows,
    kept,
    recency,
    placebo_rejected: !kept.includes('placebo'),
    n: all.length,
    base_rate: all.reduce((a, f) => a + f.y, 0) / all.length,
    base_brier_wf: brier(split.test.map(() => trainRate), split.test.map((i) => all[i]!.y)),
    base_brier_folds: [base.b1, base.b2],
    final: cur,
    wf_train: split.train.length,
    wf_test: split.test.length,
  };
}
