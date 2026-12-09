// Token radar value model (entry's own design). Node 22, standard library only, no network.
//
// Pipeline: classify -> fitted size-curve multiple -> token odds -> implied value -> bootstrap bands -> verdict economics -> farm plans.
//
//   1. A protocol HAS A TOKEN when mcap_usd, gecko_id or symbol is present; otherwise it is PRE-TOKEN.
//   2. Priced comps = has-token protocols with mcap > 0 and TVL > 0, CEX excluded (an exchange's "TVL" is reserves).
//      A Huber-robust fit of log10(mcap/TVL) on candidate terms is validated by 2-fold CV, leave-one-out and a
//      walk-forward split (lib/valuefit.ts). A term is kept only if it lowers held-out RMSE on both folds.
//   3. Token odds = a ridge logistic model of P(records a token) on all protocols, same keep rule (Brier, AUC).
//   4. implied = TVL x fitted multiple x token odds. "If it launches" = TVL x multiple.
//   5. 200 bootstrap refits of the comps give each row a rank range and value bands.
//   6. Verdict = drop share x implied x (plan capital / TVL) minus plan cost, with stated thresholds.
//   7. The board holds all watchlist slugs plus every other pre-token protocol that passes the exclusion logic.
//
// No protocol is special-cased by name: one function scores every row.

import { median, quantile } from './fit.ts';
import {
  AGE_CAP_DAYS, FAMILY_MIN_CHARS, ODDS_EXCLUDED, ODDS_TERM_LABEL, SEEDS, SHRINK_K, daysBetween, VALUE_TERM_LABEL, bandCoverage, bootstrap, coefficients, fitOdds, fitValue, mkFeat, mkOFeat,
  predictValue, valueFolds, validateOdds, validateValue,
} from './valuefit.ts';
import { validateCandidates } from './vcand.ts';
import type { Coverage, Feat, OddsFit, OddsValidation, ValueValidation, VFit } from './valuefit.ts';

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

export const MODEL_VERSION = 'v4-6';
export const BOOTSTRAP_B = 200;
export const COVERAGE_B = 200;

/** The verdict economics. Every figure is the entry's own assumption, printed on the page and used by the page's live recompute. */
export const ECON = {
  drop_share: 0.075,
  horizon_weeks: 6,
  carry_weekly: 0.0015,
  setup_tx: 8,
  weekly_tx: 3,
  hours_setup: 1.5,
  hours_week: 0.5,
  tiers: [50, 100, 200, 500],
  plan_cap: 50,
  min_wallets: 500,
  avg_deposit_usd: 5000,
  activity_multiple: 5,
  take_cap_share: 0.01,
  farm_net: 25,
  farm_nph: 25, // opportunity-cost bar: a Farm-now plan must clear $25 net per hour of the wallet owner's time
  marginal_net: 0,
};

// ---------------------------------------------------------------------------------------------
// Classification and exclusions
// ---------------------------------------------------------------------------------------------

export function hasToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
}

const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(binance|coinbase|bybit|kraken|bitget|okx|bitfinex|gemini)/i;
const EXCLUDED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** Why the watchlist's logic would leave a protocol out (as far as the ten fields tell), or null. */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (VERSIONED.test(p.name)) return 'versioned name';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped/staked/staking product';
  if (EXCHANGE_PREFIX.test(p.name)) return 'exchange product';
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return `category ${p.category}`;
  return null;
}


// ---------------------------------------------------------------------------------------------
// Verdict economics
// ---------------------------------------------------------------------------------------------

export type Verdict = 'Farm now' | 'Marginal' | 'Skip';

export interface RowEcon {
  capital_usd: number;
  gas_tx_usd: number;
  wallets: number;
  take_points_usd: number;
  take_cap_usd: number;
  take_usd: number;
  floor_take_usd: number;
  floor_net_usd: number;
  cost_usd: number;
  net_usd: number;
  hours: number;
  nph: number;
  verdict: Verdict;
}

/**
 * Points-based per-wallet allocation. Eligible wallets W = max(500, TVL / 5000) (average eligible deposit $5,000). A wallet that completes the
 * plan earns 5x the mean allocation (top-decile activity concentration): points take = implied x drop share / W x 5, capped at
 * odds x if-it-launches value x drop share x 1% of the drop pool. Cost = capital x weekly carry x weeks + gas per transaction x
 * (setup + weekly transactions x weeks). Capital is the largest tier within the plan cap (points reward activity, not deposit size, so the
 * default cap is the smallest tier). The conservative floor is the strict pro-rata slice, implied x drop share x capital / TVL.
 * The page recomputes exactly this in its browser.
 */
export function economics(implied: number, tvl: number, gasTx: number, odds: number, ifLaunch: number, drop = ECON.drop_share, weeks = ECON.horizon_weeks, cap = ECON.plan_cap): RowEcon {
  const fit = ECON.tiers.filter((t) => t <= cap);
  const capital = fit.length > 0 ? fit[fit.length - 1]! : cap;
  const wallets = Math.max(ECON.min_wallets, tvl / ECON.avg_deposit_usd);
  const points = ((implied * drop) / wallets) * ECON.activity_multiple;
  const capTake = odds * ifLaunch * drop * ECON.take_cap_share;
  const take = Math.min(points, capTake);
  const cost = capital * ECON.carry_weekly * weeks + gasTx * (ECON.setup_tx + ECON.weekly_tx * weeks);
  const net = take - cost;
  const floor = implied * drop * (capital / tvl);
  const hours = ECON.hours_setup + ECON.hours_week * weeks;
  const nph = net / hours;
  const verdict: Verdict = net >= ECON.farm_net && nph >= ECON.farm_nph ? 'Farm now' : net >= ECON.marginal_net ? 'Marginal' : 'Skip';
  return { capital_usd: capital, gas_tx_usd: gasTx, wallets, take_points_usd: points, take_cap_usd: capTake, take_usd: take, floor_take_usd: floor, floor_net_usd: floor - cost, cost_usd: cost, net_usd: net, hours, nph, verdict };
}

export interface Flips {
  drop_net25_pct: number | null; // drop share (%) at which net = the Farm-now net bar ($25)
  drop_net0_pct: number | null; // drop share (%) at which net = $0 (break-even)
  drop_farm_pct: number | null; // drop share (%) that clears BOTH Farm-now bars (net >= $25 and net / hour >= $25 / h)
  cap_nph25_usd: number | null; // capital ($) at which net / hour crosses the Farm-now bar; null when it is below the bar even at $0 capital
}

/**
 * What flips the verdict, derived only from economics() output. The take is linear in the drop share and the cost does not depend on it, so the drop share
 * that gives net = X is drop x (X + cost) / take. Cost is carry (linear in capital) plus gas, so the capital that gives net / hour = $25 is
 * (take - gas cost - 25 x hours) / (weekly carry x weeks).
 */
export function flips(e: RowEcon, drop = ECON.drop_share, weeks = ECON.horizon_weeks): Flips {
  const at = (x: number): number | null => (e.take_usd > 0 ? Math.round(1e5 * drop * (x + e.cost_usd) / e.take_usd) / 1e3 : null);
  const gasCost = e.cost_usd - e.capital_usd * ECON.carry_weekly * weeks;
  const c = (e.take_usd - gasCost - ECON.farm_nph * e.hours) / (ECON.carry_weekly * weeks);
  return { drop_net25_pct: at(ECON.farm_net), drop_net0_pct: at(ECON.marginal_net), drop_farm_pct: at(Math.max(ECON.farm_net, ECON.farm_nph * e.hours)), cap_nph25_usd: c > 0 ? Math.round(c) : null };
}

// ---------------------------------------------------------------------------------------------
// Farm plans
// ---------------------------------------------------------------------------------------------

export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** Rough one-transaction fee by chain, in dollars: the entry's own assumption, stated as such in the plan. */
export function gasUsd(chain: string): number {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return 6;
  if (c === 'bitcoin') return 3;
  if (c === 'solana' || c === 'sui' || c === 'aptos' || c === 'ton' || c === 'sei') return 0.02;
  if (c === 'bsc' || c === 'polygon' || c === 'avalanche' || c === 'tron' || c === 'cronos' || c === 'gnosis') return 0.15;
  if (['arbitrum', 'optimism', 'base', 'linea', 'scroll', 'blast', 'mantle', 'zksync era', 'manta', 'mode', 'unichain', 'ink', 'soneium', 'berachain', 'sonic', 'hyperliquid l1', 'plasma'].includes(c)) return 0.25;
  return 0.5;
}

const usd = (n: number): string => (n >= 10 || Number.isInteger(n) ? `$${Math.round(n)}` : n >= 1 ? `$${n.toFixed(1)}` : `$${n.toFixed(2)}`);


type Family =
  | 'lending' | 'dex' | 'derivatives' | 'yield' | 'staking' | 'stable' | 'rwa' | 'bridge' | 'prediction'
  | 'launchpad' | 'index' | 'privacy' | 'payments' | 'chain' | 'insurance' | 'ai' | 'nft' | 'otc' | 'generic';

function familyOf(category: string | null): Family {
  const c = (category ?? '').toLowerCase();
  if (/lending|collateral|capital allocator|risk curator/.test(c)) return 'lending';
  if (/cdp|stablecoin|algo-stable|reserve currency|dual-token|dor/.test(c)) return 'stable';
  if (/dex|liquidity manager|launchpad/.test(c)) return c.includes('launchpad') ? 'launchpad' : 'dex';
  if (/derivative|perp|option|synthetic|basis/.test(c)) return 'derivatives';
  if (/yield|farm|vault/.test(c)) return 'yield';
  if (/staking|restak/.test(c)) return 'staking';
  if (/rwa/.test(c)) return 'rwa';
  if (/bridge/.test(c)) return 'bridge';
  if (/prediction/.test(c)) return 'prediction';
  if (/index/.test(c)) return 'index';
  if (/privacy/.test(c)) return 'privacy';
  if (/payment|card/.test(c)) return 'payments';
  if (/chain/.test(c)) return 'chain';
  if (/insurance/.test(c)) return 'insurance';
  if (/ai/.test(c)) return 'ai';
  if (/nft/.test(c)) return 'nft';
  if (/otc/.test(c)) return 'otc';
  return 'generic';
}

/** The category-specific core steps (2-3), each with its own cost and time. */
function coreSteps(f: Family, p: SnapshotProtocol, chain: string, cap: number, gas: number, age: number | null): FarmStep[] {
  const n = p.name;
  const half = Math.max(10, Math.round(cap / 2));
  const tenth = Math.max(5, Math.round(cap / 5));
  switch (f) {
    case 'lending':
      if (/curator|allocator/i.test(p.category ?? '')) {
        return [
          { text: `Deposit ${usd(cap)} of a major stablecoin into one ${n}-curated vault on ${chain}, picking the vault with the most depositors, and note the net rate after the curator's fee.`, cost: `${usd(cap)} stays deposited, plus ${usd(gas * 2)} gas for approve and deposit`, time: '15 minutes' },
          { text: `Read which underlying markets the ${n} vault allocates to and what its worst-case loss would be, then move ${usd(tenth)} to a second ${n} vault with a different risk mix.`, cost: `${usd(gas * 3)} gas and any withdrawal fee`, time: '20 minutes' },
          { text: `Check the ${n} app for a points, rewards or season tab and confirm your wallet is accruing before adding more.`, cost: 'free', time: '5 minutes' },
        ];
      }
      return [
        { text: `Supply ${usd(cap)} of a major stablecoin to a ${n} market on ${chain} and note the supply rate the app shows.`, cost: `${usd(cap)} stays in the market, plus ${usd(gas * 2)} gas for approve and deposit`, time: '15 minutes' },
        { text: `Borrow a small amount (about ${usd(half / 4)}) against volatile collateral on ${n}, keeping the health factor above 2, then repay it in full a few days later.`, cost: `${usd(gas * 4)} gas plus a few cents of interest`, time: '20 minutes, repay in 3-5 days' },
        { text: `Check the ${n} app for a points, rewards or season tab and confirm your wallet is accruing before adding more.`, cost: 'free', time: '5 minutes' },
      ];
    case 'dex':
      return [
        { text: `Swap ${usd(tenth)} through ${n} on ${chain} across two different pairs, one stable and one volatile, to show organic trading.`, cost: `${usd(gas * 2)} gas plus roughly ${usd(tenth * 0.003)} in swap fees`, time: '10 minutes' },
        { text: `Add ${usd(cap)} of liquidity to a ${n} pool with healthy volume on ${chain} and record the pool address and your share.`, cost: `${usd(cap)} stays in the pool, ${usd(gas * 3)} gas, with some impermanent-loss risk`, time: '20 minutes' },
        { text: `Come back after one week to compound or rebalance the ${n} position and note fees earned against impermanent loss.`, cost: `${usd(gas * 2)} gas`, time: '10 minutes' },
      ];
    case 'derivatives':
      return [
        { text: `Deposit ${usd(cap)} of margin into ${n} on ${chain} and open one small long and one small short at 2x or less, closing both within a day.`, cost: `${usd(gas * 4)} gas plus about ${usd(cap * 0.002)} in trading fees and funding`, time: '30 minutes' },
        { text: `Hold a hedged position (spot against perp, or call against put) sized ${usd(half)} on ${n} for a week so volume and open interest both count.`, cost: `${usd(half)} of margin and ${usd(gas * 3)} gas, with liquidation risk if leverage creeps up`, time: '15 minutes plus a week of checking' },
        { text: `If ${n} offers a liquidity or vault side, put ${usd(tenth)} there once to show you used both sides of its market.`, cost: `${usd(tenth)} plus ${usd(gas * 2)} gas`, time: '10 minutes' },
      ];
    case 'yield':
      return [
        { text: `Deposit ${usd(cap)} into the largest ${n} vault on ${chain}, preferring the one with the longest track record, and keep the vault share token.`, cost: `${usd(cap)} stays deposited, ${usd(gas * 2)} gas, possible small deposit fee`, time: '15 minutes' },
        { text: `Move ${usd(tenth)} between two ${n} strategies after a week to show active use rather than a single idle deposit.`, cost: `${usd(gas * 3)} gas and any withdrawal fee the vault states`, time: '15 minutes' },
        { text: `Read ${n}'s fee and withdrawal terms before adding capital, since lockups and performance fees decide whether the position pays at all.`, cost: 'free', time: '10 minutes' },
      ];
    case 'staking':
      return [
        { text: `Stake or restake ${usd(cap)} of an asset ${n} accepts on ${chain}, choosing one operator or pool with a clean history, and keep the receipt.`, cost: `${usd(cap)} locked, ${usd(gas * 2)} gas`, time: '15 minutes' },
        { text: `Find ${n}'s unstake delay in its docs before you commit, and put the release date in your calendar.`, cost: 'free', time: '5 minutes' },
        { text: `After two weeks, delegate or re-point ${usd(tenth)} of the ${n} stake to a second operator to show the position is managed.`, cost: `${usd(gas * 2)} gas`, time: '10 minutes' },
      ];
    case 'stable':
      return [
        { text: `Mint or deposit ${usd(cap)} against collateral on ${n} (${chain}) at a collateral ratio well above the minimum, so a price dip cannot liquidate you.`, cost: `${usd(cap * 1.5)} of collateral locked, ${usd(gas * 3)} gas, a small mint or stability fee`, time: '20 minutes' },
        { text: `Put the ${n} stable asset to work once, for example in its savings or stability module or one pool, and note where its yield comes from.`, cost: `${usd(half)} deployed, ${usd(gas * 2)} gas`, time: '15 minutes' },
        { text: `Repay part of the ${n} debt after two weeks and re-borrow, so your wallet shows both mint and repay activity.`, cost: `${usd(gas * 3)} gas plus accrued fee`, time: '15 minutes' },
      ];
    case 'rwa':
      return [
        { text: `Check ${n}'s eligibility rules (region, wallet allowlist, minimum ticket) before funding, since many real-world-asset products gate who may buy.`, cost: 'free', time: '15 minutes' },
        { text: `If eligible, buy the smallest allowed amount (at most ${usd(cap)}) of the ${n} yield-bearing asset on ${chain} and hold it through at least one distribution.`, cost: `${usd(cap)} or the minimum ticket, ${usd(gas * 2)} gas`, time: '20 minutes' },
        { text: `Redeem ${usd(tenth)} of it once to learn the exit path, fees and settlement time before relying on it.`, cost: `${usd(gas * 2)} gas and any redemption fee`, time: '15 minutes plus settlement' },
      ];
    case 'bridge':
      return [
        { text: `Send ${usd(half)} of stablecoin through ${n} to ${chain} (or from it), then use the arrived funds in one other app so the route is actually exercised.`, cost: `${usd(gas * 2)} gas plus the bridge fee, typically 0.05-0.3% of the amount`, time: '20 minutes' },
        { text: `Repeat the ${n} transfer in the opposite direction with ${usd(tenth)} after a week to show round-trip use.`, cost: `${usd(gas * 2)} gas plus bridge fee`, time: '20 minutes' },
      ];
    case 'prediction':
      return [
        { text: `Fund a ${n} account with ${usd(cap)} and take small positions (${usd(tenth)} each) on three different markets, at least one on each side.`, cost: `${usd(cap)} at risk, ${usd(gas * 2)} gas`, time: '30 minutes' },
        { text: `Provide liquidity or place resting orders worth ${usd(tenth)} on a ${n} market, if it supports it, and let one market resolve.`, cost: `${usd(tenth)} at risk plus ${usd(gas)} gas`, time: '15 minutes, resolution varies' },
      ];
    case 'launchpad':
      return [
        { text: `Join one live or upcoming sale on ${n} with the minimum allocation (at most ${usd(tenth)}), and read the vesting terms first.`, cost: `${usd(tenth)} at risk and ${usd(gas * 2)} gas, with high project risk`, time: '20 minutes' },
        { text: `Lock or stake the ${n} access asset if tiers need it, but only after reading how allocation is decided.`, cost: `${usd(half)} locked, ${usd(gas * 2)} gas`, time: '15 minutes' },
      ];
    case 'index':
      return [
        { text: `Buy ${usd(cap)} of one ${n} basket on ${chain}, read its rebalancing rule, and hold it through at least one rebalance.`, cost: `${usd(cap)} invested, ${usd(gas * 2)} gas, a mint or management fee`, time: '15 minutes' },
        { text: `Redeem ${usd(tenth)} of the ${n} basket once to confirm the exit works at close to net asset value.`, cost: `${usd(gas * 2)} gas plus redemption fee`, time: '10 minutes' },
      ];
    case 'privacy':
      return [
        { text: `Make one shielded deposit of ${usd(half)} into ${n} on ${chain}, wait for the stated delay, then withdraw to a second fresh wallet.`, cost: `${usd(gas * 3)} gas plus the protocol fee`, time: '30 minutes plus the delay' },
        { text: `Check that your jurisdiction allows using ${n} before you start, and stop if it does not.`, cost: 'free', time: '10 minutes' },
      ];
    case 'payments':
      return [
        { text: `Make three small real payments of about ${usd(tenth / 2)} each through ${n} (a transfer, a top-up and a spend) from one wallet on ${chain}.`, cost: `${usd(tenth * 1.5)} spent, ${usd(gas * 3)} gas`, time: '20 minutes' },
        { text: `Complete any identity or card-ordering step ${n} requires only if you accept the data it asks for, and note any card issuance fee first.`, cost: 'possibly a card or KYC fee, see the app', time: '15 minutes' },
      ];
    case 'chain':
      return [
        { text: `Bridge ${usd(half)} to ${n} and use two or three native apps there (a swap, a lend, a stake), since activity across the ecosystem is what a chain rewards.`, cost: `${usd(gas * 6)} gas across the actions plus a bridge fee`, time: '45 minutes' },
        { text: `Delegate or stake ${usd(half)} of the native asset on ${n} to a validator with a clean record.`, cost: `${usd(half)} locked, ${usd(gas)} gas`, time: '10 minutes' },
      ];
    case 'insurance':
      return [
        { text: `Buy a small cover policy of ${usd(tenth)} from ${n} on a protocol you actually use, for the shortest term offered.`, cost: `about ${usd(tenth * 0.05)} premium plus ${usd(gas * 2)} gas`, time: '15 minutes' },
        { text: `If ${n} lets you underwrite, add ${usd(half)} to a pool you have read the claims history of.`, cost: `${usd(half)} at risk plus ${usd(gas * 2)} gas`, time: '15 minutes' },
      ];
    case 'ai':
      return [
        { text: `Use ${n}'s main product once (an agent run, a model call or a task) with the smallest paid amount, and note what it charged.`, cost: `${usd(tenth)} or less plus ${usd(gas)} gas`, time: '20 minutes' },
        { text: `Link the wallet to your ${n} account only if it asks, and avoid approving unlimited token spending.`, cost: 'free', time: '5 minutes' },
      ];
    case 'nft':
      return [
        { text: `List and buy one low-priced item (under ${usd(tenth)}) on ${n}, then relist it, so your wallet shows both sides of the market.`, cost: `${usd(tenth)} for the item plus ${usd(gas * 3)} gas and marketplace fees`, time: '30 minutes' },
        { text: `Avoid wash trading between your own wallets on ${n}: it can disqualify the wallet from any later reward.`, cost: 'free', time: '5 minutes' },
      ];
    case 'otc':
      return [
        { text: `Place and fill one small ${usd(tenth)} over-the-counter order on ${n} with a counterparty you do not control.`, cost: `${usd(tenth)} swapped plus ${usd(gas * 2)} gas`, time: '20 minutes' },
        { text: `Read the ${n} settlement terms for failed or expired orders before locking anything larger.`, cost: 'free', time: '10 minutes' },
      ];
    default:
      return [
        { text: `Make the main deposit or first transaction the ${n} app offers on ${chain}, sized at ${usd(cap)}, and keep a screenshot of the confirmation.`, cost: `${usd(cap)} stays in the position plus ${usd(gas * 2)} gas`, time: '20 minutes' },
        { text: `Use a second feature of ${n} (a different pool, market or action) with ${usd(tenth)} so your activity is not one repeated click.`, cost: `${usd(tenth)} plus ${usd(gas * 2)} gas`, time: '15 minutes' },
      ];
  }
}

export function farmPlan(p: SnapshotProtocol, age: number | null, econ: RowEcon): FarmStep[] {
  const chains = p.chains.length > 0 ? p.chains : [];
  const chain = chains[0] ?? 'its main chain';
  const gas = gasUsd(chain);
  const cap = econ.capital_usd;
  const hold = ECON.horizon_weeks * 7;
  const fam = familyOf(p.category);
  const n = p.name;
  const catLabel = p.category ?? 'uncategorised';
  const steps: FarmStep[] = [];

  steps.push({
    text: `Verdict at the default assumptions: ${econ.verdict}. Plan capital ${usd(cap)} for ${ECON.horizon_weeks} weeks, expected take ${usd(Math.max(0, econ.take_usd))} (points model, ${Math.round(econ.wallets).toLocaleString('en-US')} eligible wallets; strict pro-rata floor ${usd(econ.floor_take_usd)}), cost ${usd(econ.cost_usd)}, net ${econ.net_usd < 0 ? '-' : ''}${usd(Math.abs(econ.net_usd))}${econ.verdict === 'Skip' ? ', so size it as a small probe or skip it' : ''}.`,
    cost: `${usd(econ.cost_usd)} all in (gas plus ${(ECON.carry_weekly * 100).toFixed(2)}% a week carry on the capital)`,
    time: `about ${econ.hours.toFixed(1)} hours over ${ECON.horizon_weeks} weeks`,
  });
  steps.push({
    text: `Open a dedicated wallet for ${n} that holds only the money you will farm with, and confirm the app's address from its official docs before connecting. ${n} is listed as ${catLabel} on ${chains.length > 1 ? `${chains.length} chains, led by ${chain}` : chain}.`,
    cost: `${usd(gas)} to fund it`,
    time: '10 minutes',
  });
  if (chain.toLowerCase() !== 'ethereum' && chain !== 'its main chain' && gas < 1) {
    steps.push({
      text: `Bring about ${usd(cap + 20)} of stablecoin onto ${chain} using the cheapest route your exchange or wallet offers, and keep ${usd(Math.max(1, gas * 12))} of the native token for gas.`,
      cost: `about ${usd(Math.max(1, gas * 4))} in transfer fees`,
      time: '15-30 minutes',
    });
  } else if (gas >= 3) {
    steps.push({
      text: `Fees on ${chain} run about ${usd(gas)} per transaction, so batch the setup into as few transactions as you can and avoid peak hours.`,
      cost: `budget ${usd(gas * 6)} for the whole plan`,
      time: '10 minutes of planning',
    });
  }
  steps.push(...coreSteps(fam, p, chain, cap, gas, age));
  if (chains.length > 1) {
    const other = chains.find((c) => c !== chain) ?? chains[1]!;
    steps.push({
      text: `${n} also runs on ${other}${chains.length > 2 ? ` and ${chains.length - 2} other chain${chains.length > 3 ? 's' : ''}` : ''}: repeat one small action there (about ${usd(Math.max(5, cap / 5))}) so the wallet shows use on more than one deployment.`,
      cost: `${usd(Math.max(5, cap / 5))} plus ${usd(gasUsd(other) * 2)} gas`,
      time: '15 minutes',
    });
  }
  if (age !== null && age < 120) {
    steps.push({
      text: `${n} was first tracked only ${age} days before the snapshot, so a young deployment can change terms quickly: start small, and re-read its docs and announcements before every top-up.`,
      cost: 'free',
      time: '5 minutes a week',
    });
  }
  steps.push({
    text: `Hold the ${n} position for ${hold} days and add about ${ECON.weekly_tx} qualifying actions a week, so the activity spans several snapshot windows instead of a single day.`,
    cost: `capital stays in place, about ${usd(gas * ECON.weekly_tx)} gas a week`,
    time: `${hold} days, about ${ECON.hours_week * 60} minutes a week`,
  });
  steps.push({
    text: `If ${n} ever announces a claim, use only the link on its own site or official account, never sign an unlimited approval, and exit any position you no longer trust.`,
    cost: 'free to check, never pay to claim',
    time: '10 minutes',
  });
  return steps.slice(0, 12);
}

/** The first concrete action of the plan (the category step that follows the verdict recap and wallet setup), one line for the Farm-first shortlist. */
export function firstAction(p: SnapshotProtocol, econ: RowEcon): string {
  const chain = p.chains[0] ?? 'its main chain';
  const t = coreSteps(familyOf(p.category), p, chain, econ.capital_usd, gasUsd(chain), null)[0]!.text;
  return t.length > 170 ? `${t.slice(0, 167)}...` : t;
}

export function stepText(s: FarmStep): string {
  let t = `${s.text} Cost: ${s.cost}. Time: ${s.time}.`;
  if (t.length > 600) t = `${t.slice(0, 596)}...`;
  if (t.length < 20) t = `${t} Check the protocol's own page.`;
  return t;
}


// ---------------------------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------------------------

export interface BoardRow {
  rank: number;
  rank_lo: number;
  rank_hi: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  token_status: 'pre-token';
  on_watchlist: boolean;
  off_list: boolean;
  age_days: number | null;
  implied_value_usd: number;
  if_launch_usd: number;
  odds: number;
  band: { p10: number; p25: number; p75: number; p90: number };
  model: {
    multiple: number;
    multiple_source: string;
    size_log10: number;
    category_n: number;
    category_w: number;
    category_off: number;
    growth_pct: number;
    growth_factor: number;
    age_factor: number;
    odds_inputs: { age_days: number | null; age_imputed: boolean; log10_tvl: number; category_rate: number; chains: number; logit: number };
  };
  econ: { capital_usd: number; gas_tx_usd: number; wallets: number; take_usd: number; floor_take_usd: number; floor_net_usd: number; cost_usd: number; net_usd: number; hours: number; net_per_hour: number; verdict: Verdict; flip: Flips };
  first_action: string;
  farm_steps: string[];
}

export interface CompRow {
  slug: string;
  name: string;
  symbol: string | null;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  change_7d: number | null;
  ratio: number;
  loo_ratio: number;
  miss: number;
}

export interface LedgerRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  disposition: 'ranked' | 'live' | 'aside';
  reason: string;
}

export interface Radar {
  board: BoardRow[];
  comps: CompRow[];
  ledger: LedgerRow[];
  meta: Record<string, unknown>;
  counts: {
    protocols: number;
    has_token: number;
    pre_token: number;
    pre_token_excluded: number;
    board_rows: number;
    watchlist: number;
    watchlist_on_board: number;
    below_watchlist_floor_rows: number;
  };
  checks: { value: ValueValidation; odds: OddsValidation; coverage: Coverage[] };
}

const r4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const r5 = (n: number): number => Math.round(n * 1e5) / 1e5;
const sig6 = (n: number): number => Number(n.toPrecision(6));
const r3 = (n: number): number => Math.round(n * 1e3) / 1e3;
const r2 = (n: number): number => Math.round(n * 1e2) / 1e2;

/** Clean priced comp: market cap > 0, TVL > 0, category not in the watchlist exclusion family, no version marker and no whole word wrapped/staked/staking in the name. */
export const isPriced = (p: SnapshotProtocol): boolean =>
  p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && !(p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) && !VERSIONED.test(p.name) && !WRAPPED_WORD.test(p.name);

/** Why a protocol that records a token is not a priced comp. */
function notCompReason(p: SnapshotProtocol): string {
  if (p.mcap_usd === null) return 'token recorded, no market cap';
  if (!(p.mcap_usd > 0)) return 'token recorded, market cap 0';
  if (p.category === 'CEX') return 'token recorded, CEX reserves not comparable';
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return `token recorded, category ${p.category} not a clean comp`;
  return 'token recorded, versioned or wrapped/staked product';
}

function describeSource(fit: VFit, pred: { cat_n: number; cat_w: number }): string {
  if (fit.hasCat && pred.cat_n > 0) return `size curve + category blend (n=${pred.cat_n}, w=${r3(pred.cat_w)})`;
  if (fit.cols.includes('size')) return 'size curve';
  return 'global median';
}

export function buildRadar(snapshot: Snapshot): Radar {
  const watch = new Set(snapshot.watchlist);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const asOf = snapshot.as_of;

  // --- which protocols go on the board
  const chosen = new Map<string, SnapshotProtocol>();
  const excluded: { slug: string; reason: string }[] = [];
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  for (const p of snapshot.protocols) {
    if (chosen.has(p.slug) || hasToken(p)) continue;
    const why = exclusionReason(p);
    if (why !== null) excluded.push({ slug: p.slug, reason: why });
    else chosen.set(p.slug, p);
  }

  // --- token odds on the peer training set: protocols that already record a token or could rank on this board, AND carry a listed_at
  const peerProtos = snapshot.protocols.filter((p) => p.listed_at !== null && (hasToken(p) || chosen.has(p.slug)));
  const extraProtos = [...chosen.values()].filter((p) => p.listed_at === null);
  const peerFeats = peerProtos.map((p) => mkOFeat(p, asOf));
  const extraFeats = extraProtos.map((p) => mkOFeat(p, asOf));
  const oddsVal = validateOdds(peerFeats);
  const oddsFit: OddsFit = fitOdds(peerFeats, oddsVal.kept, extraFeats, oddsVal.recency);
  const peerIdx = new Map(peerProtos.map((p, i) => [p.slug, i]));
  const extraIdx = new Map(extraProtos.map((p, i) => [p.slug, i]));
  const oddsOf = (slug: string): number => (peerIdx.has(slug) ? oddsFit.prob[peerIdx.get(slug)!]! : oddsFit.prob_extra[extraIdx.get(slug)!]!);
  const oddsRow = (slug: string): number[] => (peerIdx.has(slug) ? oddsFit.design.Xtr[peerIdx.get(slug)!]! : oddsFit.design.Xte[extraIdx.get(slug)!]!);

  // --- value model on clean priced comps
  const compProtos = snapshot.protocols.filter(isPriced);
  const compAges = compProtos.map((p) => daysBetween(asOf, p.listed_at)).filter((d): d is number => d !== null).map((d) => Math.log1p(Math.min(AGE_CAP_DAYS, d)));
  const compAgeImpute = median(compAges);
  const comps: Feat[] = compProtos.map((p) => mkFeat(p, asOf, compAgeImpute));
  const valVal = validateValue(comps);
  valVal.rows.push(...validateCandidates(comps, valueFolds(comps.length), valVal.final));
  const vfit = fitValue(comps, valVal.kept);

  interface Scored { p: SnapshotProtocol; f: Feat; pred: ReturnType<typeof predictValue>; mult: number; odds: number; implied: number; ifLaunch: number }
  const scored: Scored[] = [...chosen.values()].map((p) => {
    const f = mkFeat(p, asOf, compAgeImpute);
    const pred = predictValue(vfit, f);
    const mult = sig6(10 ** pred.log10);
    const odds = r5(oddsOf(p.slug));
    return { p, f, pred, mult, odds, implied: Math.max(1, Math.round(p.tvl_usd * mult * odds)), ifLaunch: Math.round(p.tvl_usd * mult) };
  });
  scored.sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const rowFeats = scored.map((s) => s.f);

  // --- bootstrap: refit 200 times, rank range from refit values, value bands from the predictive draws
  const boot = bootstrap(comps, valVal.kept, rowFeats, BOOTSTRAP_B, SEEDS.bootstrap);
  const ranksPer: number[][] = scored.map(() => []);
  for (let b = 0; b < BOOTSTRAP_B; b++) {
    const vals = scored.map((s, i) => s.p.tvl_usd * 10 ** boot.logm[b]![i]! * s.odds);
    const order = vals.map((_, i) => i).sort((x, y) => vals[y]! - vals[x]! || x - y);
    order.forEach((i, pos) => ranksPer[i]!.push(pos + 1));
  }
  const coverage = bandCoverage(comps, valVal.kept, COVERAGE_B, SEEDS.coverage);

  const floor = snapshot.floor_usd;
  const board: BoardRow[] = scored.map((s, i) => {
    const noisy = boot.noisy.map((row) => s.p.tvl_usd * 10 ** row[i]! * s.odds);
    const chains = s.p.chains;
    const gas = gasUsd(chains[0] ?? 'its main chain');
    const e = economics(s.implied, s.p.tvl_usd, gas, s.odds, s.ifLaunch);
    const od = oddsFit.design;
    const xrow = oddsRow(s.p.slug);
    const ageKnown = s.p.listed_at !== null;
    const gEff = vfit.cols.includes('growth') ? 10 ** (vfit.beta[1 + vfit.cols.indexOf('growth')]! * s.f.growth) : 1;
    const aEff = vfit.cols.includes('age') ? 10 ** (vfit.beta[1 + vfit.cols.indexOf('age')]! * s.f.age) : 1;
    const catCol = od.names.indexOf('category_rate_logit');
    const catRate = catCol >= 0 ? 1 / (1 + Math.exp(-(xrow[catCol]! * od.sds[od.cont.indexOf('category_rate_logit')]! + od.means[od.cont.indexOf('category_rate_logit')]!))) : od.p0;
    const eco = { ...e };
    const row: BoardRow = {
      rank: i + 1,
      rank_lo: Math.round(quantile(ranksPer[i]!, 0.1)),
      rank_hi: Math.round(quantile(ranksPer[i]!, 0.9)),
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      token_status: 'pre-token',
      on_watchlist: watch.has(s.p.slug),
      off_list: s.p.tvl_usd >= floor && !watch.has(s.p.slug),
      age_days: s.f.age_days,
      implied_value_usd: s.implied,
      if_launch_usd: s.ifLaunch,
      odds: s.odds,
      band: { p10: Math.round(quantile(noisy, 0.1)), p25: Math.round(quantile(noisy, 0.25)), p75: Math.round(quantile(noisy, 0.75)), p90: Math.round(quantile(noisy, 0.9)) },
      model: {
        multiple: s.mult,
        multiple_source: describeSource(vfit, s.pred),
        size_log10: r4(s.f.size + 8),
        category_n: s.pred.cat_n,
        category_w: r3(s.pred.cat_w),
        category_off: r4(s.pred.cat_off),
        growth_pct: r2(s.f.growth * 100),
        growth_factor: r4(gEff),
        age_factor: r4(aEff),
        odds_inputs: { age_days: ageKnown ? s.f.age_days : null, age_imputed: !ageKnown, log10_tvl: r4(Math.log10(Math.max(1, s.p.tvl_usd))), category_rate: r4(catRate), chains: s.p.chains.length, logit: r4(Math.log(s.odds / (1 - s.odds))) },
      },
      econ: { capital_usd: eco.capital_usd, gas_tx_usd: eco.gas_tx_usd, wallets: Math.round(eco.wallets), take_usd: r2(eco.take_usd), floor_take_usd: r2(eco.floor_take_usd), floor_net_usd: r2(eco.floor_net_usd), cost_usd: r2(eco.cost_usd), net_usd: r2(eco.net_usd), hours: eco.hours, net_per_hour: r2(eco.nph), verdict: eco.verdict, flip: flips(e) },
      first_action: firstAction(s.p, e),
      farm_steps: farmPlan(s.p, s.f.age_days, e).map(stepText),
    };
    return row;
  });

  // --- priced comps with their leave-one-out prediction
  const looPred = valVal.final.loo_pred;
  const compRows: CompRow[] = compProtos
    .map((p, i) => ({
      slug: p.slug,
      name: p.name,
      symbol: p.symbol,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd!,
      change_7d: p.change_7d,
      ratio: r4(p.mcap_usd! / p.tvl_usd),
      loo_ratio: r4(10 ** looPred[i]!),
      miss: r2(10 ** Math.abs(looPred[i]! - comps[i]!.y)),
    }))
    .sort((a, b) => b.mcap_usd - a.mcap_usd || (a.slug < b.slug ? -1 : 1));

  // --- ledger: where every one of the protocols went
  const onBoard = new Set(board.map((r) => r.slug));
  const priced = new Set(compProtos.map((p) => p.slug));
  const ledger: LedgerRow[] = snapshot.protocols.map((p) => {
    let disposition: LedgerRow['disposition'] = 'aside';
    let reason = '';
    if (onBoard.has(p.slug)) { disposition = 'ranked'; reason = watch.has(p.slug) ? 'ranked, on the watchlist' : 'ranked, below the watchlist'; }
    else if (priced.has(p.slug)) { disposition = 'live'; reason = 'token trades, priced comp'; }
    else if (!hasToken(p)) reason = exclusionReason(p) ?? 'pre-token, not ranked';
    else reason = notCompReason(p);
    return { slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, disposition, reason };
  });
  const asideReasons = new Map<string, { n: number; tvl: number; top: { name: string; tvl_usd: number }[] }>();
  for (const l of ledger) {
    if (l.disposition !== 'aside') continue;
    const key = l.reason.replace(/^category /, 'category ');
    const e = asideReasons.get(key) ?? asideReasons.set(key, { n: 0, tvl: 0, top: [] }).get(key)!;
    e.n++;
    e.tvl += l.tvl_usd;
    e.top.push({ name: l.name, tvl_usd: l.tvl_usd });
  }
  const aside = [...asideReasons.entries()].map(([reason, e]) => ({ reason, n: e.n, tvl_usd: e.tvl, largest: e.top.sort((a, b) => b.tvl_usd - a.tvl_usd).slice(0, 3) })).sort((a, b) => b.n - a.n || (a.reason < b.reason ? -1 : 1));
  const largestAside = ledger.filter((l) => l.disposition === 'aside').sort((a, b) => b.tvl_usd - a.tvl_usd).slice(0, 8).map((l) => ({ name: l.name, tvl_usd: l.tvl_usd, reason: l.reason }));

  const counts = {
    protocols: snapshot.protocols.length,
    has_token: snapshot.protocols.filter(hasToken).length,
    pre_token: snapshot.protocols.filter((p) => !hasToken(p)).length,
    pre_token_excluded: excluded.length,
    board_rows: board.length,
    watchlist: snapshot.watchlist.length,
    watchlist_on_board: snapshot.watchlist.filter((s) => onBoard.has(s)).length,
    below_watchlist_floor_rows: board.filter((r) => !watch.has(r.slug)).length,
  };

  // Farm-first shortlist: the five Farm-now rows with the highest net per hour at the default assumptions (the page recomputes this list and compares)
  const farmFirst = scored
    .map((s, i) => ({ slug: s.p.slug, i, e: economics(s.implied, s.p.tvl_usd, gasUsd(s.p.chains[0] ?? 'its main chain'), s.odds, s.ifLaunch) }))
    .filter((x) => x.e.verdict === 'Farm now')
    .sort((a, b) => b.e.nph - a.e.nph || a.i - b.i)
    .slice(0, 5)
    .map((x) => x.slug);
  const verdicts = { 'Farm now': 0, Marginal: 0, Skip: 0 } as Record<Verdict, number>;
  for (const r of board) verdicts[r.econ.verdict]++;

  // --- formula text from the fitted numbers
  const coef = coefficients(vfit);
  const fmt = (v: number): string => (v < 0 ? `- ${Math.abs(v).toFixed(3)}` : `+ ${v.toFixed(3)}`);
  let exponent = `${coef.intercept!.toFixed(3)}`;
  for (const c of vfit.cols) exponent += ` ${fmt(vfit.beta[1 + vfit.cols.indexOf(c)]!)} x ${c === 'size' ? '(log10 TVL - 8)' : c}`;
  const formula = `implied = TVL x 10^(${exponent}) x P(token); P = logistic(${oddsFit.design.names.map((n, k) => (k === 0 ? r3(oddsFit.beta[0]!).toString() : `${oddsFit.beta[k]! < 0 ? '-' : '+'} ${Math.abs(oddsFit.beta[k]!).toFixed(3)} x ${n}`)).join(' ')})`;

  const meta: Record<string, unknown> = {
    model_version: MODEL_VERSION,
    model_note: modelNote(valVal, oddsVal, coverage, vfit),
    formula,
    as_of: asOf,
    source: snapshot.source,
    floor_usd: floor,
    counts,
    watchlist: snapshot.watchlist,
    total_implied_usd: board.reduce((a, r) => a + r.implied_value_usd, 0),
    seeds: SEEDS,
    bootstrap: { B: BOOTSTRAP_B, seed: SEEDS.bootstrap, coverage_B: COVERAGE_B, coverage: coverage.map((c) => ({ ...c, stated: c.stated, measured: r4(c.measured) })) },
    value_model: {
      n_comps: comps.length,
      comps_rule: 'market cap > 0, TVL > 0, category not in {Bridge, Canonical Bridge, Liquid Staking, Liquid Restaking, Restaked BTC, CEX}, no version marker in the name, no whole word wrapped/staked/staking',
      shrink_k: SHRINK_K,
      huber_c: 1.345,
      kept: valVal.kept,
      placebo_rejected: valVal.placebo_rejected,
      coef: Object.fromEntries(Object.entries(coef).map(([k, v]) => [k, r4(v)])),
      resid_scale: r4(vfit.scale),
      final_cv: cvOut(valVal.final),
      terms: valVal.rows.map((r) => ({ id: r.id, label: r.label, status: r.status, f1: r4(r.cv.f1), f2: r4(r.cv.f2), d_f1: r4(r.d_f1), d_f2: r4(r.d_f2), loo: r4(r.cv.loo), loo_miss: r2(r.cv.loo_miss), wf: r4(r.cv.wf), wf_miss: r2(r.cv.wf_miss) })),
      categories: [...vfit.catOff.entries()].map(([c, v]) => ({ category: c, n: v.n, median_resid: r4(v.med) })).sort((a, b) => b.n - a.n || (a.category < b.category ? -1 : 1)),
    },
    odds_model: {
      n: oddsVal.n,
      train_rule: 'protocols that already record a token (mcap, gecko id or symbol) or could rank on this board (all 40 watchlist slugs plus pre-token protocols passing the exclusions), AND carry a non-null listed_at',
      n_token: peerFeats.filter((f) => f.y === 1).length,
      n_pre: peerFeats.filter((f) => f.y === 0).length,
      family_rule: `first alphanumeric word of the name (at least ${FAMILY_MIN_CHARS} characters) matches another training protocol that records a token (tested only; excluded from the final model)`,
      age_imputed_rows: board.filter((r) => r.model.odds_inputs.age_imputed).length,
      age_impute_days: Math.round(Math.expm1(oddsFit.design.age_impute)),
      base_rate: r4(oddsVal.base_rate),
      kept: oddsVal.kept,
      recency: oddsVal.recency,
      placebo_rejected: oddsVal.placebo_rejected,
      ridge: 1,
      te_m: 5,
      wf_train: oddsVal.wf_train,
      wf_test: oddsVal.wf_test,
      base_brier_wf: r4(oddsVal.base_brier_wf),
      final: { b1: r4(oddsVal.final.b1), b2: r4(oddsVal.final.b2), auc1: r3(oddsVal.final.auc1), auc2: r3(oddsVal.final.auc2), auc_oof: r3(oddsVal.final.auc_oof), wf_brier: r4(oddsVal.final.wf_brier), wf_auc: r3(oddsVal.final.wf_auc) },
      base_brier_folds: oddsVal.base_brier_folds.map(r4),
      coef: oddsFit.design.names.map((n, k) => ({ name: n, beta: r4(oddsFit.beta[k]!) })),
      standardise: oddsFit.design.cont.map((n, k) => ({ name: n, mean: r4(oddsFit.design.means[k]!), sd: r4(oddsFit.design.sds[k]!) })),
      base_logit_rate: r4(oddsFit.design.p0),
      terms: oddsVal.rows.map((r) => ({ id: r.id, label: r.label, status: r.status, b1: r4(r.cv.b1), b2: r4(r.cv.b2), auc_oof: r3(r.cv.auc_oof), wf_brier: r4(r.cv.wf_brier), wf_auc: r3(r.cv.wf_auc) })),
    },
    farm_first: farmFirst,
    econ: { ...ECON, verdict_counts: verdicts, rule: 'eligible wallets W = max(500, TVL / 5000) (assumption: average eligible deposit $5,000); a wallet that completes the plan earns 5x the mean allocation (assumption: top-decile activity concentration); take = min(implied x drop share / W x 5, odds x if-it-launches x drop share x 1%); cost = capital x carry x weeks + gas x (setup tx + weekly tx x weeks); capital = largest tier within the capital cap; floor = implied x drop share x capital / TVL (strict pro-rata)' },
    accounting: {
      total: snapshot.protocols.length,
      ranked: board.length,
      live_comps: compProtos.length,
      aside: snapshot.protocols.length - board.length - compProtos.length,
      aside_reasons: aside,
      largest_aside: largestAside,
      off_list_rows: board.filter((r) => r.off_list).length,
      off_list_step_down: 'none: off-list rows get the OFF-LIST badge and no odds adjustment, because no kept odds term supports one (the name-family term was tested and excluded)',
      family_excluded_reason: ODDS_EXCLUDED.family ?? '',
    },
    ledger,
  };

  return { board, comps: compRows, ledger, meta, counts, checks: { value: valVal, odds: oddsVal, coverage } };
}

const cvOut = (c: { f1: number; f2: number; loo: number; loo_miss: number; wf: number; wf_miss: number }): Record<string, number> => ({ f1: r4(c.f1), f2: r4(c.f2), loo: r4(c.loo), loo_miss: r2(c.loo_miss), wf: r4(c.wf), wf_miss: r2(c.wf_miss) });

function modelNote(v: ValueValidation, o: OddsValidation, cov: Coverage[], fit: VFit): string {
  const kept = v.kept.map((t) => VALUE_TERM_LABEL[t]).join(', ') || 'none';
  const dropped = v.rows.filter((r) => r.status === 'not kept' || r.status === 'rejected').map((r) => r.label).join('; ');
  const okept = o.kept.map((t) => ODDS_TERM_LABEL[t]).join(', ') || 'none';
  const odropped = o.rows.filter((r) => r.status === 'not kept' || r.status === 'rejected' || r.status === 'excluded').map((r) => r.label).join('; ');
  const c = (b: string, basis: string): string => { const x = cov.find((y) => y.band === b && y.basis === basis)!; return `${Math.round(x.measured * 100)}% of ${Math.round(x.stated * 100)}%`; };
  return (
    `Implied value = TVL x fitted multiple x token odds. The multiple is a Huber-robust fit of log10(market cap / TVL) on ${fit.cols.length > 0 ? 'the terms that survived held-out testing' : 'the global median'} ` +
    `over the clean priced comps (market cap and TVL above zero, no bridge, liquid-staking or CEX category, no version marker or wrapped/staked/staking word in the name). Value terms kept: ${kept}. Tested and not kept: ${dropped}. ` +
    `A term is kept only if it lowers held-out RMSE on both halves of a seeded 2-fold split; the placebo (name length) must come out rejected${v.placebo_rejected ? ' and did' : ' and did NOT, which is flagged'}. ` +
    `Token odds come from a ridge logistic fit of P(records a token) on ${o.n} peer protocols (those that record a token or could rank on this board, all with a listed_at). Odds terms kept: ${okept}. Tested and not kept: ${odropped}. Placebo ${o.placebo_rejected ? 'rejected' : 'NOT rejected'}. ` +
    `Bands are 200 bootstrap refits plus a resampled residual; measured coverage of P10-P90 is ${c('P10-P90', 'leave-one-out')} leave-one-out and ${c('P10-P90', 'walk-forward')} walk-forward, P25-P75 ${c('P25-P75', 'leave-one-out')} and ${c('P25-P75', 'walk-forward')}. ` +
    `Implied value is this entry's own claim about what a token might be worth if the record stayed as it is; it does not predict whether or when a token is issued, and a protocol that records no token here may still have one DefiLlama does not carry.`
  );
}

/** board.json's meta (shared by data.js). */
export function boardMeta(_snapshot: Snapshot, radar: Radar): Record<string, unknown> {
  return radar.meta;
}

/** The dashboard's whole dataset as one script (no fetch, no network). */
export function dataScript(snapshot: Snapshot, radar: Radar): string {
  const meta = { ...boardMeta(snapshot, radar) };
  const data = { meta, rows: radar.board, comps: radar.comps };
  return `window.RADAR=${JSON.stringify(data)};\n`;
}

// ---------------------------------------------------------------------------------------------
// Parsing and the gate's own checks
// ---------------------------------------------------------------------------------------------

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not an object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('no as_of date');
  if (typeof o.floor_usd !== 'number' || !(o.floor_usd > 0)) throw new SnapshotError('no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('no watchlist of slugs');
  const str = (v: unknown): string | null => (typeof v === 'string' && v !== '-' && v !== '' ? v : null);
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null) throw new SnapshotError(`protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number') throw new SnapshotError(`protocol ${i} lacks slug, name or tvl_usd`);
    return {
      slug: p.slug,
      name: p.name,
      category: str(p.category),
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: num(p.change_7d),
      mcap_usd: num(p.mcap_usd),
      listed_at: str(p.listed_at),
      gecko_id: str(p.gecko_id),
      symbol: str(p.symbol),
    } satisfies SnapshotProtocol;
  });
  return { as_of: o.as_of, source: typeof o.source === 'string' ? o.source : '', floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why the board would fail the gate (rows, ranks, order, coverage, farm steps), or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `${board.length} rows, the gate wants 100 to 4000`;
  const slugs = new Set(board.map((r) => r.slug));
  if (slugs.size !== board.length) return 'a slug appears twice';
  const known = new Set(snapshot.protocols.map((p) => p.slug));
  const invented = board.filter((r) => !known.has(r.slug));
  if (invented.length > 0) return `invented slugs: ${invented.slice(0, 3).map((r) => r.slug).join(', ')}`;
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `watchlist slugs missing: ${missing.slice(0, 5).join(', ')}`;
  for (let i = 0; i < board.length; i++) {
    const r = board[i]!;
    if (r.rank !== i + 1) return `rank ${r.rank} at position ${i + 1}`;
    if (i > 0 && r.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i}`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 1e14) return `${r.slug} implied value ${r.implied_value_usd}`;
    if (r.name.trim() === '' || /\s/.test(r.slug) || r.slug.length > 128) return `${r.slug} has a bad name or slug`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
  }
  if (new Set(board.map((r) => r.farm_steps.join('|'))).size !== board.length) return 'two rows share a farm plan';
  if (board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) return 'all implied values are equal';
  return null;
}
