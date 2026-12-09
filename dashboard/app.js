(function () {
  'use strict';
  var R = window.RADAR, M = R.meta, ROWS = R.rows, COMPS = R.comps, LED = M.ledger, E = M.econ, VM = M.value_model, OM = M.odds_model, C = M.counts, A = M.accounting;
  var CUR = { 'Risk Curators': 1, 'Onchain Capital Allocator': 1 };
  var $ = function (s, e) { return (e || document).querySelector(s); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };

  // ---------- formatting ----------
  function usd(n) {
    if (n == null) return '—';
    var a = Math.abs(n), s = n < 0 ? '-' : '';
    if (a >= 1e9) return s + '$' + (a / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return s + '$' + (a / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M';
    if (a >= 1e4) return s + '$' + (a / 1e3).toFixed(0) + 'K';
    if (a >= 1e3) return s + '$' + (a / 1e3).toFixed(1) + 'K';
    return s + '$' + (a >= 100 ? Math.round(a) : a.toFixed(a >= 10 ? 1 : 2));
  }
  function full(n) { return '$' + Math.round(n).toLocaleString('en-US'); }
  function pct(v) { return v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(1) + '%'; }
  function p0(v) { return Math.round(v * 100) + '%'; }
  function mu(v) { return v == null ? '—' : v < 1 ? v.toFixed(4) : v.toFixed(2); }
  function chainsText(r) { return r.chains.length ? r.chains.join(', ') : '—'; }
  function chg(v) { return '<td class="n ' + (v == null ? '' : v >= 0 ? 'up' : 'dn') + '">' + pct(v) + '</td>'; }

  // ---------- verdict economics, recomputed from row data and the current controls ----------
  var S = { view: 'board', sel: null, cat: '', chain: '', q: '', list: '', v: '', tier: '', cap: E.plan_cap, drop: E.drop_share * 100, wk: E.horizon_weeks, disp: '', sort: 'rank', dir: 1 };
  var DEF = { board: ['rank', 1], ledger: ['tvl', -1], live: ['mcap', -1] };
  function eco(r, drop, wk, cap) {
    drop = drop == null ? S.drop / 100 : drop; wk = wk == null ? S.wk : wk; cap = cap == null ? S.cap : cap;
    var imp = r.implied_value_usd, fit = E.tiers.filter(function (t) { return t <= cap; });
    var capital = fit.length ? fit[fit.length - 1] : cap;
    var wallets = Math.max(E.min_wallets, r.tvl_usd / E.avg_deposit_usd);
    var pts = imp * drop / wallets * E.activity_multiple, capTake = r.odds * r.if_launch_usd * drop * E.take_cap_share, take = Math.min(pts, capTake);
    var carry = capital * E.carry_weekly * wk, gas = r.econ.gas_tx_usd * (E.setup_tx + E.weekly_tx * wk), cost = carry + gas;
    var net = take - cost, hours = E.hours_setup + E.hours_week * wk, nph = net / hours;
    var verdict = net >= E.farm_net && nph >= E.farm_nph ? 'Farm now' : net >= E.marginal_net ? 'Marginal' : 'Skip';
    var floor = imp * drop * (capital / r.tvl_usd);
    return { capital: capital, wallets: wallets, pts: pts, capTake: capTake, take: take, floor: floor, floorNet: floor - cost, carry: carry, gas: gas, cost: cost, net: net, hours: hours, nph: nph, verdict: verdict, be: take > 0 ? drop * cost / take : Infinity };
  }
  // what flips the verdict: same arithmetic as flips() in lib/model.ts, from the eco() output
  function flips(e, drop, wk) {
    var at = function (x) { return e.take > 0 ? Math.round(1e5 * drop * (x + e.cost) / e.take) / 1e3 : null; }, c = (e.take - e.gas - E.farm_nph * e.hours) / (E.carry_weekly * wk);
    return { d25: at(E.farm_net), d0: at(E.marginal_net), dF: at(Math.max(E.farm_net, E.farm_nph * e.hours)), cap: c > 0 ? Math.round(c) : null };
  }
  function firstFive() {
    return ROWS.map(function (r, i) { return { r: r, i: i, e: eco(r, E.drop_share, E.horizon_weeks, E.plan_cap) }; }).filter(function (x) { return x.e.verdict === 'Farm now'; })
      .sort(function (a, b) { return b.e.nph - a.e.nph || a.i - b.i; }).slice(0, 5);
  }
  var VORD = { 'Farm now': 0, Marginal: 1, Skip: 2 };
  function vcls(v) { return v === 'Farm now' ? 'f' : v === 'Marginal' ? 'm' : ''; }

  // ---------- header, KPI cards, formula, accounting, integrity, evidence panels ----------
  var VC = { cand_pool: 1, cand_knn: 1, cand_ridge: 1 }, OC = { recency: 1, era: 1, nogrowth: 1 };
  var VT = VM.terms.filter(function (t) { return t.id !== 'global' && !VC[t.id]; }), OT = OM.terms.filter(function (t) { return t.id !== 'base' && !OC[t.id]; });
  var VCT = VM.terms.filter(function (t) { return VC[t.id]; }), OCT = OM.terms.filter(function (t) { return OC[t.id]; });
  var VCK = VCT.filter(function (t) { return t.status === 'kept'; }).length, OCK = OCT.filter(function (t) { return t.status === 'kept'; }).length;
  var VBASE = VM.terms[0], BC = M.bootstrap.coverage;
  function cov(b, basis) { return BC.filter(function (c) { return c.band === b && c.basis === basis; })[0]; }
  function renderHead() {
    $('#prov').textContent = 'DefiLlama snapshot ' + M.as_of + ' · ' + C.protocols + ' protocols ≥ $' + (M.floor_usd / 1e6) + 'M TVL · model ' + M.model_version + ' · verdicts, the farm count, the shortlist and the integrity strip are recomputed in this page from data.js';
    var vk = VM.kept, ok = OM.kept, sig = [['TVL', vk.indexOf('size') >= 0, ok.indexOf('tvl') >= 0], ['7-day growth', vk.indexOf('growth') >= 0, ok.indexOf('growth') >= 0], ['no-token age', vk.indexOf('age') >= 0, ok.indexOf('age') >= 0]];
    var all = sig.every(function (x) { return x[1] || x[2]; });
    var txt = sig.map(function (x) { return x[0] + (x[1] && x[2] ? ' (multiple and odds)' : x[1] ? ' (multiple)' : x[2] ? ' (odds)' : ' (rejected, no effect)'); }).join(', ');
    var cf = VM.coef, ex = cf.intercept + Object.keys(cf).filter(function (k) { return k !== 'intercept'; }).map(function (k) { return (cf[k] < 0 ? ' − ' : ' + ') + Math.abs(cf[k]) + '×' + (k === 'size_per_log10_tvl' ? '(log10 TVL−8)' : k === 'age_per_ln_day' ? '(ln(1+age days)−6)' : k); }).join('');
    $('#formula').innerHTML = '<b>implied = TVL × multiple × odds</b> · multiple = 10^(' + esc(ex) + ') · odds = logistic fit on ' + OM.n + ' peers (' + OM.kept.join(', ') + ') · ' + (all ? 'all three snapshot signals drive every row: ' : 'signals driving the rows: ') + esc(txt) + '. No hand-set factors.';
  }
  function renderKpis() {
    var cv = VM.final_cv, of = OM.final, vc = { 'Farm now': 0, Marginal: 0, Skip: 0 }, w = cov('P10-P90', 'walk-forward'), l = cov('P10-P90', 'leave-one-out');
    ROWS.forEach(function (r) { vc[eco(r).verdict]++; });
    var k = function (a, b, c) { return '<div class="kpi"><small>' + a + '</small><b>' + b + '</b><span>' + c + '</span></div>'; };
    $('#kpis').innerHTML =
      k('Out-of-sample miss', '×' + cv.loo_miss.toFixed(2), 'leave-one-out median miss, n ' + VM.n_comps + ' (flat ×' + VBASE.loo_miss.toFixed(2) + '). Walk-forward, n ' + w.n + ': ×' + cv.wf_miss.toFixed(2) + ' vs flat ×' + VBASE.wf_miss.toFixed(2) + '; RMSE ' + cv.wf.toFixed(2) + ' vs ' + VBASE.wf.toFixed(2)) +
      k('Range honesty', p0(w.measured) + ' of ' + p0(w.stated), 'P10–P90 held on walk-forward comps (n ' + w.n + '); leave-one-out ' + p0(l.measured) + ' (n ' + l.n + ')') +
      k('Token odds', of.b1.toFixed(3) + '/' + of.b2.toFixed(3) + ' · ' + of.auc_oof.toFixed(2), '2-fold Brier (both folds) · pooled AUC. Walk-forward Brier ' + of.wf_brier.toFixed(3) + ' · AUC ' + of.wf_auc.toFixed(2) + '; base rate ' + p0(OM.base_rate)) +
      k('Terms survived', VM.kept.length + '/' + VT.length + ' · ' + OM.kept.length + '/' + OT.length, 'value · odds kept on both 2-fold halves. Round-6 candidates passed: ' + VCK + '/' + VCT.length + ' value, ' + OCK + '/' + OCT.length + ' odds. Placebos rejected, family excluded') +
      k('Worth farming', vc['Farm now'] + ' of ' + ROWS.length, 'Farm now: net ≥ $' + E.farm_net + ' and ≥ $' + E.farm_nph + '/h · ' + vc.Marginal + ' marginal · ' + vc.Skip + ' skip') +
      k('Watchlist covered', M.watchlist.filter(function (s) { return ROWS.some(function (r) { return r.slug === s; }); }).length + '/' + C.watchlist, 'plus ' + C.below_watchlist_floor_rows + ' ranked rows below the list');
  }
  function renderAcct() {
    var t = A.total, w = function (n) { return (100 * n / t).toFixed(2) + '%'; }, lg = function (c, n, l) { return '<span><i style="background:' + c + '"></i><b>' + n + '</b> ' + l + '</span>'; };
    var big = A.largest_aside.slice(0, 3).map(function (l) { return esc(l.name) + ' ' + usd(l.tvl_usd); }).join(' · ');
    $('#acct').innerHTML = '<h2 class="t">Accounting · ' + t + ' protocols, every one placed</h2>' +
      '<div class="sb"><i class="a" style="width:' + w(A.ranked) + '"></i><i class="b" style="width:' + w(A.live_comps) + '"></i><i class="c" style="width:' + w(A.aside) + '"></i></div>' +
      '<div class="lg">' + lg('var(--hi)', A.ranked, 'ranked') + lg('#6fb89a', A.live_comps, 'live priced comps') + lg('#9aa59e', A.aside, 'set aside') + '<span>= <b>' + (A.ranked + A.live_comps + A.aside) + '</b></span></div>' +
      '<p><b>Largest set aside:</b> ' + big + '. <b>' + A.off_list_rows + '</b> ranked rows ≥ $' + (M.floor_usd / 1e6) + 'M are OFF-LIST (not on the watchlist); no kept odds term supports an adjustment.</p>';
  }
  function renderFirst() {
    var f = firstFive(), d = (E.drop_share * 100) + '% drop · ' + E.horizon_weeks + ' wk · $' + E.plan_cap;
    $('#first').innerHTML = '<h2 class="t">Farm first · top 5 Farm-now rows by net per hour · ' + d + '</h2><table><thead><tr><th>#</th><th>Protocol</th><th>First action</th><th class="n">Capital</th><th class="n">Take</th><th class="n">Cost</th><th class="n">Net / h</th></tr></thead><tbody>' +
      f.map(function (x, k) { var r = x.r, e = x.e; return '<tr tabindex="0" data-slug="' + esc(r.slug) + '"><td class="n">' + (k + 1) + '</td><td class="nm">' + esc(r.name) + '<small>board #' + r.rank + ' · ' + usd(r.tvl_usd) + ' TVL</small></td><td class="ac" title="' + esc(r.first_action) + '">' + esc(r.first_action.replace(/^(.{30,}?),.*$/, '$1')) + '</td><td class="n">$' + e.capital + '</td><td class="n">' + usd(e.take) + '</td><td class="n">' + usd(e.cost) + '</td><td class="n up">' + usd(e.nph) + '</td></tr>'; }).join('') +
      '</tbody></table><p>High net / h on small protocols reflects the points model’s ' + E.min_wallets + '-wallet minimum. Click a row for its plan and what flips it.</p>';
  }
  function renderInteg() {
    var ch = integrity(), ok = ch.filter(function (c) { return c[0]; }).length;
    $('#integ').innerHTML = '<h2 class="t">Integrity · recomputed here · ' + ok + '/' + ch.length + '</h2>' + ch.map(function (c) { return '<span' + (c[0] ? '' : ' class="bad"') + '>' + esc(c[1]) + '</span>'; }).join('');
  }
  var SHORT = { global: 'Flat multiple (baseline)', size: 'Size curve (log TVL)', category: 'Category blend', growth: '7-day growth', age: 'No-token age', chains: 'Chain count', placebo: 'Placebo: name length', base: 'Base rate (baseline)', tvl: 'Log TVL', family: 'Off-list proxy: family', cand_pool: 'v4 A · partial pooling', cand_knn: 'v4 B · kNN blend', cand_ridge: 'v4 C · ridge on mcap', recency: 'v4 · recency weights', era: 'v4 · era base rate', nogrowth: 'v4 · drop growth' };
  function stc(s) { return s === 'kept' || s === 'baseline' ? 'k' : s === 'rejected' ? 'r' : ''; }
  function renderEvp() {
    var th = function (a) { return '<tr>' + a.map(function (x, i) { return '<th' + (i && i < a.length - 1 ? ' class="n"' : '') + '>' + x + '</th>'; }).join('') + '</tr>'; };
    var vr = VM.terms.map(function (t) { return '<tr class="' + stc(t.status) + '"><td class="tm">' + (SHORT[t.id] || t.id) + '</td><td class="n">' + t.f1.toFixed(2) + ' · ' + t.f2.toFixed(2) + '</td><td class="n">×' + t.loo_miss.toFixed(2) + '</td><td class="n">×' + t.wf_miss.toFixed(2) + '</td><td>' + t.status + '</td></tr>'; }).join('');
    var or = OM.terms.map(function (t) { return '<tr class="' + stc(t.status) + '"><td class="tm">' + (SHORT[t.id] || t.id) + '</td><td class="n">' + t.b1.toFixed(3) + ' · ' + t.b2.toFixed(3) + '</td><td class="n">' + t.auc_oof.toFixed(2) + '</td><td class="n">' + t.wf_brier.toFixed(2) + ' · ' + t.wf_auc.toFixed(2) + '</td><td>' + t.status + '</td></tr>'; }).join('');
    var cr = BC.map(function (c) { return '<tr><td>' + c.band + '</td><td>' + c.basis + '</td><td class="n">' + p0(c.stated) + '</td><td class="n">' + p0(c.measured) + '</td><td class="n">' + c.n + '</td></tr>'; }).join('');
    var l8 = cov('P10-P90', 'leave-one-out'), w8 = cov('P10-P90', 'walk-forward'), narrow = w8.measured < w8.stated - 0.05 || l8.measured < l8.stated - 0.05;
    $('#evp').innerHTML =
      '<div class="card"><h2 class="t">Value model · ' + VM.n_comps + ' priced comps</h2><table><thead>' + th(['Term', '2-fold RMSE', 'LOO miss', 'Walk-fwd', 'Status']) + '</thead><tbody>' + vr + '</tbody></table><p>Kept only if both 2-fold RMSEs fall. Candidates A–C must beat size + age on both: ' + VCK + ' of ' + VCT.length + ' did, so size + age stays.</p></div>' +
      '<div class="card"><h2 class="t">Token odds · ' + OM.n + ' peers (' + OM.n_token + ' token, ' + OM.n_pre + ' none)</h2><table><thead>' + th(['Term', '2-fold Brier', 'AUC', 'Walk-fwd B · AUC', 'Status']) + '</thead><tbody>' + or + '</tbody></table><p>Walk-forward: oldest ' + OM.wf_train + ' fit, newest ' + OM.wf_test + ' tested. Candidates need a lower walk-forward Brier and no worse 2-fold Brier: ' + OCK + ' of ' + OCT.length + ' did. Family: label leak.</p></div>' +
      '<div class="card"><h2 class="t">Range honesty · stated vs measured</h2><table><thead>' + th(['Band', 'Held out', 'Stated', 'Measured', 'n']) + '</thead><tbody>' + cr + '</tbody></table><p>Bands cover ' + (narrow ? 'less than' : 'about') + ' what they state (P10–P90: ' + p0(l8.measured) + ' leave-one-out, ' + p0(w8.measured) + ' walk-forward, stated ' + p0(l8.stated) + '): read them ' + (narrow ? 'as too narrow' : 'as fair') + '. They cover multiple scatter, not odds error.</p></div>';
  }
  function integrity() {
    var n = ROWS.length, rec = 0, rk = 0, mono = 0, sum = 0, ver = 0, wl = {}, i, r, ev, fl, q, ff = firstFive(), fm = 0;
    for (i = 0; i < n; i++) {
      r = ROWS[i];
      if (Math.max(1, Math.round(r.tvl_usd * r.model.multiple * r.odds)) === r.implied_value_usd) rec++;
      if (r.rank === i + 1) rk++;
      if (i === 0 || r.implied_value_usd <= ROWS[i - 1].implied_value_usd) mono++;
      sum += r.implied_value_usd; wl[r.slug] = 1;
      ev = eco(r, E.drop_share, E.horizon_weeks, E.plan_cap); fl = flips(ev, E.drop_share, E.horizon_weeks); q = r.econ.flip;
      if (ev.verdict === r.econ.verdict && fl.d25 === q.drop_net25_pct && fl.d0 === q.drop_net0_pct && fl.dF === q.drop_farm_pct && fl.cap === q.cap_nph25_usd) ver++;
    }
    ff.forEach(function (x, k) { if (x.r.slug === M.farm_first[k]) fm++; });
    var wc = M.watchlist.filter(function (s) { return wl[s]; }).length, seen = {}; LED.forEach(function (l) { seen[l.slug] = 1; });
    var pv = VM.terms.filter(function (t) { return t.id === 'placebo'; })[0], po = OM.terms.filter(function (t) { return t.id === 'placebo'; })[0];
    return [
      [rec === n, 'rows recomputed ' + rec + '/' + n],
      [rk === n, 'ranks ' + rk + '/' + n],
      [mono === n, 'never rise ' + mono + '/' + n],
      [sum === M.total_implied_usd, 'total = board.json ' + usd(M.total_implied_usd)],
      [wc === M.watchlist.length, 'watchlist ' + wc + '/' + M.watchlist.length],
      [Object.keys(seen).length === C.protocols, 'ledger ' + Object.keys(seen).length + '/' + C.protocols],
      [ver === n, 'verdicts + flip points ' + ver + '/' + n],
      [fm === 5 && ff.length === 5, 'Farm-first shortlist ' + fm + '/5 = main.ts'],
      [pv.status === 'rejected' && po.status === 'rejected', 'placebos ' + pv.status + ' (value, odds)']
    ];
  }

  // ---------- columns ----------
  function oddsBar(o) { return '<span class="ob"><i style="width:' + Math.round(o * 100) + '%"></i></span>' + p0(o); }
  function badge(r) { return (r.on_watchlist ? '<i title="On the make.fun watchlist">WATCHLIST</i>' : r.off_list ? '<i class="off" title="At or above the floor but not on the watchlist (a parent protocol may exist)">OFF-LIST</i>' : '') + (CUR[r.category] ? '<em title="TVL largely counts deposits into other protocols’ vaults; implied value can double-count">dbl?</em>' : ''); }
  var COLS = {
    board: [
      { k: 'rank', l: '#', n: 1, v: function (r) { return r.rank; }, c: function (r) { return '<td class="n">' + r.rank + '<small>' + (r.rank_lo === r.rank_hi ? '±0' : r.rank_lo + '–' + r.rank_hi) + '</small></td>'; } },
      { k: 'name', l: 'Protocol', v: function (r) { return r.name.toLowerCase(); }, c: function (r) { return '<td class="nm" title="' + esc(r.name) + '">' + esc(r.name) + badge(r) + '<small>' + esc(r.category) + '</small></td>'; } },
      { k: 'tvl', l: 'TVL', n: 1, v: function (r) { return r.tvl_usd; }, c: function (r) { return '<td class="n">' + usd(r.tvl_usd) + '</td>'; } },
      { k: 'chg', l: '7d', n: 1, v: function (r) { return r.change_7d; }, c: function (r) { return chg(r.change_7d); } },
      { k: 'age', l: 'No token', n: 1, cls: 'hid', v: function (r) { return r.age_days; }, c: function (r) { return '<td class="n hid">' + (r.age_days == null ? '—' : r.age_days + ' d') + '</td>'; } },
      { k: 'odds', l: 'Token odds', n: 1, v: function (r) { return r.odds; }, c: function (r) { return '<td class="n">' + oddsBar(r.odds) + '</td>'; } },
      { k: 'launch', l: 'If it launches', n: 1, cls: 'hid', v: function (r) { return r.if_launch_usd; }, c: function (r) { return '<td class="n hid">' + usd(r.if_launch_usd) + '<small>×' + mu(r.model.multiple) + '</small></td>'; } },
      { k: 'implied', l: 'Implied value', n: 1, v: function (r) { return r.implied_value_usd; }, c: function (r) { return '<td class="n iv">' + usd(r.implied_value_usd) + '<small>' + usd(r.band.p25) + '–' + usd(r.band.p75) + '</small></td>'; } },
      { k: 'verdict', l: 'Verdict', v: function (r) { return VORD[r.e.verdict]; }, c: function (r) { return '<td><span class="vd ' + vcls(r.e.verdict) + '">' + r.e.verdict + '</span><small>$' + r.e.capital + ' · ' + S.wk + ' wk</small></td>'; } },
      { k: 'net', l: 'Net', n: 1, v: function (r) { return r.e.net; }, c: function (r) { return '<td class="n ' + (r.e.net >= 0 ? 'up' : 'dn') + '">' + usd(r.e.net) + '</td>'; } },
      { k: 'nph', l: 'Net / h', n: 1, cls: 'hid', v: function (r) { return r.e.nph; }, c: function (r) { return '<td class="n hid">' + usd(r.e.nph) + '</td>'; } }
    ],
    ledger: [
      { k: 'name', l: 'Protocol', v: function (r) { return r.name.toLowerCase(); }, c: function (r) { return '<td class="nm">' + esc(r.name) + '</td>'; } },
      { k: 'cat', l: 'Category', v: function (r) { return (r.category || '').toLowerCase(); }, c: function (r) { return '<td>' + esc(r.category) + '</td>'; } },
      { k: 'tvl', l: 'TVL', n: 1, v: function (r) { return r.tvl_usd; }, c: function (r) { return '<td class="n">' + usd(r.tvl_usd) + '</td>'; } },
      { k: 'disp', l: 'Disposition', v: function (r) { return r.disposition; }, c: function (r) { return '<td>' + { ranked: 'ranked', live: 'live token', aside: 'set aside' }[r.disposition] + '</td>'; } },
      { k: 'why', l: 'Reason', v: function (r) { return r.reason; }, c: function (r) { return '<td style="max-width:360px">' + esc(r.reason) + '</td>'; } }
    ],
    live: [
      { k: 'name', l: 'Protocol', v: function (r) { return r.name.toLowerCase(); }, c: function (r) { return '<td class="nm">' + esc(r.name) + '<small>' + esc(r.category) + '</small></td>'; } },
      { k: 'sym', l: 'Symbol', v: function (r) { return (r.symbol || '').toLowerCase() || null; }, c: function (r) { return '<td>' + esc(r.symbol || '—') + '</td>'; } },
      { k: 'mcap', l: 'Market cap', n: 1, v: function (r) { return r.mcap_usd; }, c: function (r) { return '<td class="n">' + usd(r.mcap_usd) + '</td>'; } },
      { k: 'tvl', l: 'TVL', n: 1, v: function (r) { return r.tvl_usd; }, c: function (r) { return '<td class="n">' + usd(r.tvl_usd) + '</td>'; } },
      { k: 'chg', l: '7d', n: 1, v: function (r) { return r.change_7d; }, c: function (r) { return chg(r.change_7d); } },
      { k: 'ratio', l: 'Mcap / TVL', n: 1, v: function (r) { return r.ratio; }, c: function (r) { return '<td class="n">×' + mu(r.ratio) + '</td>'; } },
      { k: 'loo', l: 'Left-out fit', n: 1, v: function (r) { return r.loo_ratio; }, c: function (r) { return '<td class="n">×' + mu(r.loo_ratio) + '</td>'; } },
      { k: 'miss', l: 'Miss', n: 1, v: function (r) { return r.miss; }, c: function (r) { return '<td class="n">×' + r.miss.toFixed(2) + '</td>'; } }
    ]
  };

  // ---------- state in the URL hash ----------
  var KEYS = ['cat', 'chain', 'q', 'list', 'v', 'tier', 'cap', 'drop', 'wk', 'disp', 'ev'];
  var DK = { cap: E.plan_cap, drop: E.drop_share * 100, wk: E.horizon_weeks };
  function parseHash() {
    var h = location.hash.replace(/^#\/?/, ''), qs = '', i = h.indexOf('?');
    if (i >= 0) { qs = h.slice(i + 1); h = h.slice(0, i); }
    var p = h.split('/');
    S.view = p[0] === 'ledger' || p[0] === 'live' || p[0] === 'model' ? p[0] : 'board';
    S.sel = p[0] === 'p' && p[1] ? decodeURIComponent(p[1]) : null;
    var o = {}; qs.split('&').forEach(function (kv) { if (kv) { var a = kv.split('='); o[a[0]] = decodeURIComponent(a[1] || ''); } });
    KEYS.forEach(function (k) { S[k] = k in DK ? (o[k] ? +o[k] : DK[k]) : (o[k] || ''); });
    var d = DEF[S.view] || DEF.board;
    S.sort = o.s || d[0]; S.dir = o.d ? +o.d : d[1];
  }
  function hash(over) {
    var s = {}, k; for (k in S) s[k] = S[k]; for (k in (over || {})) s[k] = over[k];
    var d = DEF[s.view] || DEF.board, a = [];
    KEYS.forEach(function (x) { if (s[x] !== '' && s[x] !== DK[x]) a.push(x + '=' + encodeURIComponent(s[x])); });
    if (s.sort !== d[0] || s.dir !== d[1]) a.push('s=' + s.sort, 'd=' + s.dir);
    return '#/' + (s.sel ? 'p/' + encodeURIComponent(s.sel) : s.view) + (a.length ? '?' + a.join('&') : '');
  }
  function go(over) { var h = hash(over); if (location.hash === h) route(); else location.hash = h; }

  // ---------- data selection ----------
  function dataset() { return S.view === 'ledger' ? LED : S.view === 'live' ? COMPS : ROWS; }
  function pick() {
    var q = S.q.trim().toLowerCase(), ds = dataset();
    if (S.view === 'board') ds.forEach(function (r) { r.e = eco(r); });
    var rows = ds.filter(function (r) {
      if (S.cat && r.category !== S.cat) return false;
      if (S.chain && r.chains && r.chains.indexOf(S.chain) < 0) return false;
      if (S.view === 'board') {
        if (S.v && r.e.verdict !== S.v) return false;
        if (S.list === 'wl' && !r.on_watchlist) return false;
        if (S.list === 'off' && !r.off_list) return false;
      }
      if (S.view === 'ledger' && S.disp && r.disposition !== S.disp) return false;
      return !q || (r.name + ' ' + r.slug + ' ' + (r.symbol || '') + ' ' + (r.category || '')).toLowerCase().indexOf(q) >= 0;
    });
    var col = COLS[S.view].filter(function (c) { return c.k === S.sort; })[0] || COLS[S.view][0], dir = S.dir;
    rows.sort(function (a, b) {
      var x = col.v(a), y = col.v(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      return (x < y ? -1 : x > y ? 1 : 0) * dir || (a.name < b.name ? -1 : 1);
    });
    return rows;
  }

  // ---------- bar ----------
  var app = $('#app'), bar$ = $('#bar');
  function opts(list, cur, all) { return '<option value="">' + all + '</option>' + list.map(function (x) { return '<option' + (x === cur ? ' selected' : '') + ' value="' + esc(x) + '">' + esc(x) + '</option>'; }).join(''); }
  function uniq(rows, f) { var m = {}; rows.forEach(function (r) { f(r).forEach(function (x) { if (x) m[x] = 1; }); }); return Object.keys(m).sort(function (a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : 1; }); }
  function renderBar() {
    var tab = function (v, t, n) { var d = DEF[v] || DEF.board; return '<a href="' + hash({ view: v, sel: null, cat: '', chain: '', q: '', list: '', v: '', tier: '', disp: '', sort: d[0], dir: d[1] }) + '"' + (S.view === v ? ' aria-current="page"' : '') + '>' + t + (n != null ? ' <em>' + n + '</em>' : '') + '</a>'; };
    var h = '<div class="tabs">' + tab('board', 'Board', ROWS.length) + tab('ledger', 'Ledger · all protocols', LED.length) + tab('live', 'Live tokens · priced comps', COMPS.length) + tab('model', 'Model &amp; validation') + '</div>';
    if (S.view !== 'model') {
      var ds = dataset(), chip = function (key, val, label) { return '<button type="button" data-chip="' + key + '" data-val="' + val + '" aria-pressed="' + (S[key] === val) + '">' + label + '</button>'; };
      h += '<div class="filters">';
      if (S.view === 'board') {
        h += '<div class="chips" role="group" aria-label="Verdict">' + chip('v', '', 'All') + chip('v', 'Farm now', 'Farm now') + chip('v', 'Marginal', 'Marginal') + chip('v', 'Skip', 'Skip') + '</div>' +
          '<label>capital<select id="fcap" aria-label="Plan capital">' + E.tiers.map(function (t) { return '<option' + (t === S.cap ? ' selected' : '') + ' value="' + t + '">$' + t + '</option>'; }).join('') + '</select></label>' +
          '<label>drop<input type="range" id="fdrop" min="1" max="60" step="0.5" value="' + S.drop + '" aria-label="Drop share"><b id="vdrop">' + S.drop + '%</b></label>' +
          '<label>horizon<input type="range" id="fwk" min="2" max="26" step="1" value="' + S.wk + '" aria-label="Horizon in weeks"><b id="vwk">' + S.wk + ' wk</b></label>' +
          '<select id="flist" aria-label="List">' + '<option value="">All rows</option><option value="wl"' + (S.list === 'wl' ? ' selected' : '') + '>Watchlist</option><option value="off"' + (S.list === 'off' ? ' selected' : '') + '>Off-list</option></select>';
      }
      if (S.view === 'ledger') h += '<div class="chips" role="group" aria-label="Disposition">' + chip('disp', '', 'All') + chip('disp', 'ranked', 'Ranked') + chip('disp', 'live', 'Live') + chip('disp', 'aside', 'Set aside') + '</div>';
      if (S.view === 'board') h += '<label>sort<select id="fsort" aria-label="Sort by">' + COLS.board.map(function (c) { return '<option' + (c.k === S.sort ? ' selected' : '') + ' value="' + c.k + '">' + c.l + '</option>'; }).join('') + '</select></label>';
      h += '<select id="fcat" aria-label="Category">' + opts(uniq(ds, function (r) { return [r.category]; }), S.cat, 'All categories') + '</select>';
      if (S.view !== 'ledger') h += '<select id="fchain" aria-label="Chain">' + opts(uniq(ds, function (r) { return r.chains; }), S.chain, 'All chains') + '</select>';
      h += '<input type="search" id="fq" placeholder="Search…" aria-label="Search" value="' + esc(S.q) + '"><span class="cnt" id="cnt"></span>';
      if (S.view === 'board') h += '<button class="btn" type="button" id="xcsv">CSV</button><button class="btn" type="button" id="xjson">JSON</button>';
      h += '<button class="btn" type="button" id="freset">Reset</button><button class="btn" type="button" id="fev" aria-pressed="' + (S.ev !== '0') + '">Evidence ' + (S.ev === '0' ? '▸ show' : '▾ hide') + '</button></div>';
    }
    bar$.innerHTML = h;
  }

  // ---------- table ----------
  function renderTable() {
    var rows = pick(), cols = COLS[S.view], sel = S.sel;
    var head = '<tr>' + cols.map(function (c) { var on = c.k === S.sort; return '<th class="' + (c.n ? 'n ' : '') + (c.cls || '') + '"' + (on ? ' aria-sort="' + (S.dir > 0 ? 'ascending' : 'descending') + '"' : '') + '><button type="button" data-sort="' + c.k + '">' + c.l + '</button></th>'; }).join('') + '</tr>';
    var body = rows.map(function (r) { return '<tr' + (S.view === 'board' ? ' tabindex="0" data-slug="' + esc(r.slug) + '"' : '') + (r.slug === sel ? ' class="sel"' : '') + '>' + cols.map(function (c) { return c.c(r); }).join('') + '</tr>'; }).join('');
    var tb = $('#tbox'), top = tb.scrollTop;
    tb.innerHTML = '<table><thead>' + head + '</thead><tbody>' + body + '</tbody></table>' + (rows.length ? '' : '<div class="empty">No rows match these filters at the current controls.</div>');
    tb.scrollTop = top;
    var cnt = $('#cnt'); if (cnt) cnt.innerHTML = '<b>' + rows.length + '</b> / ' + dataset().length;
    window.__rows = rows;
  }

  // ---------- detail ----------
  function stepParts(s) { var m = /^(.*?)\s*Cost:\s*(.*?)\s*Time:\s*(.*)$/.exec(s); return m ? { t: m[1], c: m[2], d: m[3] } : { t: s, c: '', d: '' }; }
  function kv(a, b, c) { return '<div><dt>' + a + '</dt><dd>' + b + (c ? '<small>' + c + '</small>' : '') + '</dd></div>'; }
  function renderDetail(r) {
    var m = r.model, oi = m.odds_inputs, e = eco(r), b = r.band;
    var steps = r.farm_steps.map(function (s) { var p = stepParts(s); return '<li><p>' + esc(p.t) + '</p>' + (p.c || p.d ? '<div class="ct2"><span>Cost <b>' + esc(p.c.replace(/\.$/, '')) + '</b></span><span>Time <b>' + esc(p.d.replace(/\.$/, '')) + '</b></span></div>' : '') + '</li>'; }).join('');
    var sc = VM.coef, kept = function (id) { return VM.kept.indexOf(id) >= 0; }, ok = function (id) { return OM.kept.indexOf(id) >= 0; };
    return '<aside class="detail" aria-label="Protocol detail"><div class="dh"><div><h2>' + esc(r.name) + '</h2><div class="sub">#' + r.rank + ' (P10–P90 of 200 refits: ' + r.rank_lo + '–' + r.rank_hi + ') · ' + esc(r.category) + ' · ' + esc(chainsText(r)) + '</div></div><button class="x" type="button" id="close" aria-label="Close detail">✕</button></div>' +
      '<div class="big"><small>Implied value ' + (r.on_watchlist ? '· watchlist' : r.off_list ? '· off-list' : '') + '</small>' + full(r.implied_value_usd) + '</div>' +
      '<div class="eq">' + usd(r.tvl_usd) + ' TVL × ' + mu(m.multiple) + ' multiple × ' + r.odds.toFixed(5) + ' odds = ' + full(r.implied_value_usd) + '<br>if it launches: ' + full(r.if_launch_usd) + ' · P25–P75 ' + usd(b.p25) + '–' + usd(b.p75) + ' · P10–P90 ' + usd(b.p10) + '–' + usd(b.p90) + '</div>' +
      '<h3>Verdict · ' + e.verdict + '</h3><dl class="kv">' +
      kv('Take · points model', usd(e.take), full(r.implied_value_usd) + ' × ' + S.drop + '% / ' + Math.round(e.wallets).toLocaleString('en-US') + ' wallets × ' + E.activity_multiple + ' = ' + usd(e.pts) + (e.capTake < e.pts ? '; capped at 1% of pool ' + usd(e.capTake) : '; 1% cap ' + usd(e.capTake) + ' not binding')) +
      kv('Cost', usd(e.cost), '$' + e.capital + ' × ' + (E.carry_weekly * 100).toFixed(2) + '% × ' + S.wk + ' wk = ' + usd(e.carry) + ' + gas ' + usd(e.gas) + ' (' + usd(r.econ.gas_tx_usd) + ' × ' + (E.setup_tx + E.weekly_tx * S.wk) + ' tx)') +
      kv('Net', usd(e.net), usd(e.nph) + ' / h over ' + e.hours.toFixed(1) + ' h') +
      kv('Floor · strict pro-rata', usd(e.floor), 'capital / TVL share: ' + full(r.implied_value_usd) + ' × ' + S.drop + '% × $' + e.capital + ' / TVL; net ' + usd(e.floorNet)) +
      kv('Break-even drop', (e.be * 100).toFixed(2) + '%', 'drop share where the points-model net = 0') + '</dl>' +
      '<div class="eq" style="margin-top:6px">Farm now needs net ≥ $' + E.farm_net + ' and ≥ $' + E.farm_nph + ' / h; Marginal needs net ≥ $' + E.marginal_net + '; else Skip.</div>' +
      (function () { var f = flips(e, S.drop / 100, S.wk), d = function (v) { return v == null ? 'never' : v.toFixed(2) + '%'; }; return '<h3>What flips this verdict</h3><dl class="kv">' +
        kv('Net = $' + E.farm_net, d(f.d25) + ' drop', 'drop share where net reaches the $' + E.farm_net + ' Farm-now bar (now ' + S.drop + '%)') +
        kv('Net = $0', d(f.d0) + ' drop', 'break-even drop share') +
        kv('Farm now at', d(f.dF) + ' drop', 'both bars: net ≥ $' + E.farm_net + ' and ≥ $' + E.farm_nph + ' / h = net ≥ ' + usd(E.farm_nph * e.hours)) +
        kv('Net / h = $' + E.farm_nph, f.cap == null ? 'not at any capital' : '$' + f.cap.toLocaleString('en-US') + ' capital', f.cap == null ? 'net / h is below the bar even with no capital at risk' : 'capital where net / h crosses the bar (more capital only adds carry; tiers stop at $' + E.tiers[E.tiers.length - 1] + ')') + '</dl>'; })() +
      '<h3>Farm plan · ' + r.farm_steps.length + ' steps, each with cost and time</h3><ol class="steps">' + steps + '</ol>' +
      '<h3>Value model inputs</h3><dl class="kv">' +
      kv('TVL', full(r.tvl_usd), 'snapshot') +
      kv('Multiple ×' + mu(m.multiple), esc(m.multiple_source), kept('size') ? '10^(' + sc.intercept + ' + (' + sc.size_per_log10_tvl + ') × (' + m.size_log10 + ' − 8))' : 'global median') +
      kv('7d growth', pct(r.change_7d), kept('growth') ? 'factor ×' + m.growth_factor : 'not kept in the value fit; used in the odds') +
      kv('No-token age', r.age_days == null ? 'unknown' : r.age_days + ' d', kept('age') ? 'factor ×' + m.age_factor : 'not kept in the value fit; used in the odds') + '</dl>' +
      '<h3>Token odds ' + (r.odds * 100).toFixed(1) + '%</h3><dl class="kv">' +
      kv('Age term', r.age_days == null ? 'no listed_at' : 'ln(1+' + r.age_days + ') = ' + Math.log(1 + r.age_days).toFixed(2), (r.age_days == null ? 'peer median (' + OM.age_impute_days + ' d) used; ' : '') + (ok('age') ? 'kept' : 'not kept')) +
      kv('Category rate', p0(oi.category_rate), ok('category') ? 'kept; leave-one-out rate of ' + esc(r.category) : 'not kept') +
      kv('Chains', oi.chains, ok('chains') ? 'kept, ln count' : 'not kept') +
      kv('Log TVL / growth', oi.log10_tvl.toFixed(2) + ' / ' + pct(r.change_7d), (ok('tvl') ? 'TVL kept' : 'TVL not kept') + ', ' + (ok('growth') ? 'growth kept (higher growth lowers odds)' : 'growth not kept')) + '</dl>' +
      '<h3>Bootstrap ranges · 200 refits</h3><dl class="kv">' + kv('Rank range', r.rank_lo + '–' + r.rank_hi, 'P10–P90, refit multiple, odds fixed') + kv('Value P10–P90', usd(b.p10) + '–' + usd(b.p90), 'refit plus resampled residual') + '</dl>' +
      (CUR[r.category] ? '<div class="warn"><b>Double-count risk.</b> ' + esc(r.category) + ' TVL largely counts deposits into other protocols’ vaults, so this implied value may count the same money twice.</div>' : '') +
      '</aside>';
  }

  // ---------- model page ----------
  function renderModel() {
    var cov = M.bootstrap.coverage, vt = VM.terms, ot = OM.terms, cm = VM.categories.slice(0, 12);
    var th = function (a) { return '<tr>' + a.map(function (x, i) { return '<th' + (i && i < a.length - 1 ? ' class="n"' : '') + '><button type="button">' + x + '</button></th>'; }).join('') + '</tr>'; };
    var vrows = vt.map(function (t) { return '<tr class="' + stc(t.status) + '"><td>' + esc(t.label) + '</td><td class="n">' + t.f1.toFixed(3) + '</td><td class="n">' + t.f2.toFixed(3) + '</td><td class="n">×' + t.loo_miss.toFixed(2) + '</td><td class="n">' + t.wf.toFixed(3) + ' · ×' + t.wf_miss.toFixed(2) + '</td><td>' + t.status + '</td></tr>'; }).join('');
    var orows = ot.map(function (t) { return '<tr class="' + stc(t.status) + '"><td>' + esc(t.label) + '</td><td class="n">' + t.b1.toFixed(4) + '</td><td class="n">' + t.b2.toFixed(4) + '</td><td class="n">' + t.auc_oof.toFixed(3) + '</td><td class="n">' + t.wf_brier.toFixed(4) + ' · ' + t.wf_auc.toFixed(3) + '</td><td>' + t.status + '</td></tr>'; }).join('');
    var crows = cov.map(function (c) { return '<tr><td>' + c.band + ' · ' + c.basis + '</td><td class="n">' + p0(c.stated) + '</td><td class="n">' + p0(c.measured) + '</td><td class="n">' + c.n + '</td></tr>'; }).join('');
    var c80 = cov[1], c50 = cov[0], w80 = cov[3], w50 = cov[2];
    var read = 'The ' + c80.band + ' band is meant to hold 80% of priced comps and held ' + p0(c80.measured) + ' when each comp was left out and the fit redone; ' + c50.band + ' is meant to hold 50% and held ' + p0(c50.measured) + ' (n = ' + c80.n + '); on the newest ' + w80.n + ' comps, fit on older ones, they held ' + p0(w80.measured) + ' and ' + p0(w50.measured) + '. Both fall ' + (c80.measured < c80.stated ? 'short of' : 'at or above') + ' the stated level, so read the bands as ' + (c80.measured < c80.stated ? 'slightly narrow' : 'honest') + '. They cover refit noise and residual scatter on the multiple only: they do not cover the odds model or structural error, and the term selection was not repeated inside each leave-one-out refit.';
    var ec = E, d = ec.verdict_counts;
    return '<div class="page"><section class="full"><h2>Model</h2><p>' + esc(M.model_note) + '</p><div class="f">' + esc(M.formula) + '</div></section>' +
      '<section><h2>Value model · log10(mcap / TVL) on ' + VM.n_comps + ' priced comps</h2><table class="mt"><thead>' + th(['Term added in order', '2-fold A', '2-fold B', 'LOO miss', 'Walk-fwd RMSE · miss', 'Status']) + '</thead><tbody>' + vrows + '</tbody></table><p style="margin-top:8px;color:var(--dim)">RMSE in log10; a term is kept only if both 2-fold RMSEs fall. Comps: ' + esc(VM.comps_rule) + '. Final fit: ' + esc(Object.keys(VM.coef).map(function (k) { return k + ' ' + VM.coef[k]; }).join(', ')) + '; Huber scale ' + VM.resid_scale + '. Category blend weight n/(n+' + VM.shrink_k + ').</p></section>' +
      '<section><h2>Token odds · P(records a token) on ' + OM.n + ' peers</h2><table class="mt"><thead>' + th(['Term added in order', 'Brier A', 'Brier B', 'AUC (2-fold)', 'Walk-fwd Brier · AUC', 'Status']) + '</thead><tbody>' + orows + '</tbody></table><p style="margin-top:8px;color:var(--dim)">Walk-forward: fit on the oldest listings (' + OM.wf_train + ' protocols), test on the newest ' + OM.wf_test + '. Training rule: ' + esc(OM.train_rule) + '. Name-family term (tested, status excluded): ' + esc(OM.family_rule) + '; ' + esc(A.family_excluded_reason) + '. ' + OM.age_imputed_rows + ' board rows have no listed_at and use the peer median age (' + OM.age_impute_days + ' d). Base rate ' + p0(OM.base_rate) + '. The odds measure how much a protocol resembles ones that record a token, not a launch forecast.</p></section>' +
      '<section><h2>Range honesty</h2><table class="mt"><thead>' + th(['Band · held out', 'Stated', 'Measured', 'n']) + '</thead><tbody>' + crows + '</tbody></table><p style="margin-top:8px">' + read + '</p></section>' +
      '<section><h2>Verdict economics</h2><p>' + esc(ec.rule) + '. Defaults: drop share ' + (ec.drop_share * 100) + '%, ' + ec.horizon_weeks + ' weeks, carry ' + (ec.carry_weekly * 100).toFixed(2) + '% a week, ' + ec.setup_tx + ' setup + ' + ec.weekly_tx + ' weekly transactions, tiers $' + ec.tiers.join(' / $') + ', cap $' + ec.plan_cap + '. Farm now: net ≥ $' + ec.farm_net + ' and ≥ $' + ec.farm_nph + ' / h. At defaults: ' + d['Farm now'] + ' Farm now, ' + d.Marginal + ' Marginal, ' + d.Skip + ' Skip. Each detail view also shows the strict pro-rata floor (capital / TVL share), the conservative bound under the points model. Each detail view lists what flips the verdict: the drop share at net $25, $0 and Farm now, and the capital where net / h crosses $25.</p>' +
      '<h2 style="margin-top:14px">Largest category offsets (kept: ' + (VM.kept.indexOf('category') >= 0 ? 'yes' : 'no, shown for reference') + ')</h2><table class="mt"><tbody>' + cm.map(function (c) { return '<tr><td>' + esc(c.category) + '</td><td class="n">n ' + c.n + '</td><td class="n">' + c.median_resid + '</td></tr>'; }).join('') + '</tbody></table></section>' +
      '<section class="full"><h2>Caveat</h2><div class="caveat"><p><b>Curators and allocators can double-count.</b> Their TVL largely counts deposits into other protocols’ vaults, so their implied values are upper bounds. Rows are marked <b>dbl?</b>.</p><p>Implied value is a claim from public snapshot numbers, not a prediction that a token will launch. Growth and category terms were tested and are reported above whether or not they survived.</p></div></section></div>';
  }

  // ---------- routing ----------
  function route() {
    parseHash();
    renderHead(); renderKpis(); renderFirst(); renderAcct(); renderInteg(); renderEvp(); renderBar();
    $('#evidence').style.display = S.sel || S.ev === '0' ? 'none' : '';
    if (S.view === 'model') { app.innerHTML = renderModel(); return; }
    var r = S.sel ? ROWS.filter(function (x) { return x.slug === S.sel; })[0] : null;
    app.innerHTML = '<div class="wrap' + (r ? ' split' : '') + '"><div class="tbox" id="tbox"></div>' + (r ? renderDetail(r) : '') + '</div>';
    renderTable();
    var row = $('tr.sel'); if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  }

  // ---------- export ----------
  function download(name, type, text) {
    var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: type })); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  }
  function exportRows() {
    return (window.__rows || []).map(function (r) { return { rank: r.rank, slug: r.slug, name: r.name, category: r.category, tvl_usd: r.tvl_usd, change_7d: r.change_7d, age_days: r.age_days, odds: r.odds, if_launch_usd: r.if_launch_usd, implied_value_usd: r.implied_value_usd, p25_usd: r.band.p25, p75_usd: r.band.p75, verdict: r.e.verdict, capital_usd: r.e.capital, net_usd: +r.e.net.toFixed(2), net_per_hour_usd: +r.e.nph.toFixed(2) }; });
  }
  function csv(rows) {
    if (!rows.length) return '';
    var k = Object.keys(rows[0]);
    return k.join(',') + '\n' + rows.map(function (r) { return k.map(function (x) { var v = r[x]; return v == null ? '' : /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : v; }).join(','); }).join('\n') + '\n';
  }

  // ---------- events ----------
  document.addEventListener('click', function (e) {
    var t = e.target, b = t.closest ? t.closest('[data-sort]') : null;
    if (b) { var k = b.getAttribute('data-sort'); go({ sort: k, dir: S.sort === k ? -S.dir : (k === 'name' || k === 'cat' || k === 'sym' || k === 'rank' || k === 'why' || k === 'disp' ? 1 : -1) }); return; }
    var ch = t.closest ? t.closest('[data-chip]') : null;
    if (ch) { var o = {}; o[ch.getAttribute('data-chip')] = ch.getAttribute('data-val'); go(o); return; }
    var tr = t.closest ? t.closest('tr[data-slug]') : null;
    if (tr) { go({ view: 'board', sel: tr.getAttribute('data-slug') }); return; }
    if (t.id === 'close') { go({ sel: null }); return; }
    if (t.id === 'xcsv') download('token-radar-board.csv', 'text/csv', csv(exportRows()));
    if (t.id === 'xjson') download('token-radar-board.json', 'application/json', JSON.stringify(exportRows(), null, 1));
    if (t.id === 'fev') { go({ ev: S.ev === '0' ? '' : '0' }); return; }
    if (t.id === 'freset') go({ cat: '', chain: '', q: '', list: '', v: '', tier: '', disp: '', cap: DK.cap, drop: DK.drop, wk: DK.wk });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && S.sel) { go({ sel: null }); return; }
    var tr = e.target.closest && e.target.closest('tr[data-slug]');
    if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); go({ sel: tr.getAttribute('data-slug') }); }
    if (tr && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { var n = e.key === 'ArrowDown' ? tr.nextElementSibling : tr.previousElementSibling; if (n) { e.preventDefault(); n.focus(); } }
  });
  function live(over) { for (var k in over) S[k] = over[k]; history.replaceState(null, '', hash({})); renderTable(); renderKpis(); }
  document.addEventListener('input', function (e) {
    var id = e.target.id;
    if (id === 'fq') live({ q: e.target.value });
    else if (id === 'fdrop') { $('#vdrop').textContent = e.target.value + '%'; live({ drop: +e.target.value }); }
    else if (id === 'fwk') { $('#vwk').textContent = e.target.value + ' wk'; live({ wk: +e.target.value }); }
  });
  document.addEventListener('change', function (e) {
    var id = e.target.id, v = e.target.value;
    if (id === 'fcat') live({ cat: v }); else if (id === 'fchain') live({ chain: v });
    else if (id === 'fcap') live({ cap: +v }); else if (id === 'flist') live({ list: v });
    else if (id === 'fsort') go({ sort: v, dir: v === 'name' || v === 'rank' ? 1 : -1 });
  });
  window.addEventListener('hashchange', route);
  route();
})();
