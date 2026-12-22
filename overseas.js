// =====================================================================
// 海外股（美股、港股、日股、A股）— 依券商分類，全部以美元計
// 依賴 index.html 的共用工具：$, fmt, sgn, pct, cls, css, uid, store, baseOpts, download, S（即時報價網址）
// =====================================================================
"use strict";
window.OS = (() => {
  const LS_OS = "twp_os_v1", LS_HIST = "twp_os_hist_v1", LS_MKT = "twp_market", LS_SCOPE = "twp_os_scope",
    LS_SORT = "twp_os_sort", LS_HIDE = "twp_os_hidden";
  const BENCH = { spx: "^GSPC", ndx: "^IXIC" };
  const CCY_SYM = { USD: "$", HKD: "HK$", JPY: "¥", CNY: "CN¥" };
  const KIND_ZH = { ib: "IB 型（融資）", etoro: "eToro 型（槓桿部位）", cash: "現金型" };
  const TYPE_ZH = { buy: "買進", sell: "賣出", div: "股利", dep: "入金", wd: "出金", int: "利息", fee: "費用" };
  const CASH_TYPES = ["div", "dep", "wd", "int", "fee"];

  const DEFAULT = () => ({
    brokers: [
      { id: "ib", name: "IB", kind: "ib", maint: 0.25, rate: 0.06, cashBal: "", cashAsOf: "" },
      { id: "etoro", name: "eToro", kind: "etoro", maint: 0, rate: 0.065, cashBal: "", cashAsOf: "" },
    ],
    trades: [],
    settings: { sec: 30, trackFrom: "" },
  });
  let OSD = Object.assign(DEFAULT(), store.get(LS_OS, {}));
  OSD.settings = Object.assign(DEFAULT().settings, OSD.settings || {});
  const save = () => store.set(LS_OS, OSD);

  let H = { series: {}, key: "", at: 0 };       // 歷史日線（含即時報價併入）
  let live = { at: 0, status: "off", err: "", quotes: {} };
  let R = null;                                  // 目前範圍的計算結果
  let BR = {};                                   // 各券商單獨計算結果（給券商表）
  let scope = store.get(LS_SCOPE, "all");
  let range = "66", rangeFrom = "", rangeTo = "", rangeYear = "";
  let holdSort = store.get(LS_SORT, { key: "mv", dir: -1 });
  const hidden = new Set(store.get(LS_HIDE, []));
  let charts = {}, timer = null, busy = false, editingId = null, loading = false;

  // ---------------------------------------------------------------- 工具
  const fmtU = (v, d = 2) => v == null || isNaN(v) ? "—" : (v < 0 ? "-$" : "$") + fmt(Math.abs(v), d);
  const sgnU = (v, d = 2) => v == null || isNaN(v) ? "—" : (v > 0 ? "+$" : v < 0 ? "-$" : "$") + fmt(Math.abs(v), d);
  const ccyOf = sym => /\.HK$/.test(sym) ? "HKD" : /\.T$/.test(sym) ? "JPY" : /\.(SS|SZ|BJ)$/.test(sym) ? "CNY" : "USD";
  const seriesCcy = sym => (H.series[sym] && H.series[sym].ccy) || ccyOf(sym);
  const fxSym = ccy => ccy + "=X";
  const fmtP = (v, ccy) => v == null ? "—" : `${CCY_SYM[ccy] || ""}${fmt(v, ccy === "JPY" ? 1 : 2)}`;
  const mktOf = sym => /\.HK$/.test(sym) ? "HK" : /\.T$/.test(sym) ? "JP" : /\.(SS|SZ|BJ)$/.test(sym) ? "CN" : "US";
  const brokerById = id => OSD.brokers.find(b => b.id === id);
  const bname = id => (brokerById(id) || { name: id }).name;
  const symName = sym => (H.series[sym] && H.series[sym].name) || (live.quotes[sym] && live.quotes[sym].name) || "";
  const workerUrl = () => (S.liveUrl || "").replace(/\/+$/, "");
  const todayTW = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Taipei" });

  function normSym(raw, mkt) {
    let v = String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
    if (!v) return "";
    if (/^\d+\.HK$/.test(v)) return String(parseInt(v, 10)).padStart(4, "0") + ".HK";
    if (/[.=^]/.test(v)) return /^[A-Z]+\.[A-Z]{1,2}$/.test(v) && !/\.(HK|T|SS|SZ|BJ)$/.test(v) ? v.replace(".", "-") : v;
    if (mkt === "HK") return String(parseInt(v, 10) || v).padStart(4, "0") + ".HK";
    if (mkt === "JP") return v + ".T";
    if (mkt === "CN") return v + (/^[569]/.test(v) ? ".SS" : /^[48]/.test(v) ? ".BJ" : ".SZ");
    return v;
  }

  // ---------------------------------------------------------------- 歷史資料
  function neededSyms() {
    const syms = [...new Set(OSD.trades.filter(t => t.sym).map(t => t.sym))];
    const fx = [...new Set(syms.map(ccyOf).filter(c => c !== "USD").map(fxSym))];
    return { syms, all: [...syms, ...fx, BENCH.spx, BENCH.ndx] };
  }
  function histFrom() {
    const d = new Date(); d.setFullYear(d.getFullYear() - 2);
    const two = d.toISOString().slice(0, 10);
    const first = OSD.trades.reduce((m, t) => (!m || t.date < m ? t.date : m), "");
    return first && first < two ? first : two;
  }
  async function getJSON(url, ms = 25000) {
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { cache: "no-store", signal: ctl.signal });
      const js = await r.json().catch(() => ({}));
      if (!r.ok || js.error) throw new Error(js.error || ("HTTP " + r.status));
      return js;
    } catch (e) { throw e.name === "AbortError" ? new Error("逾時") : e; }
    finally { clearTimeout(to); }
  }
  async function loadHist(force) {
    const { all } = neededSyms();
    const from = histFrom();
    const key = all.slice().sort().join(",") + "|" + from;
    if (!force && H.key === key && Date.now() - H.at < 6 * 3600e3) return;
    if (!force) {
      try {
        const c = JSON.parse(localStorage.getItem(LS_HIST) || "null");
        if (c && c.key === key && Date.now() - c.at < 6 * 3600e3) { H = c; return; }
      } catch { /* 讀不到快取就重抓 */ }
    }
    if (!workerUrl()) throw new Error("NO_WORKER");
    const series = {}, errors = {};
    for (let i = 0; i < all.length; i += 35) {
      const chunk = all.slice(i, i + 35);
      const js = await getJSON(`${workerUrl()}/?h=${encodeURIComponent(chunk.join(","))}&from=${from}`, 40000);
      if (!js.series) throw new Error("OLD_WORKER");
      Object.assign(series, js.series); Object.assign(errors, js.errors || {});
    }
    H = { key, at: Date.now(), series, errors };
    try { localStorage.setItem(LS_HIST, JSON.stringify(H)); } catch { /* 空間不足就不快取 */ }
  }
  function mergeQuote(sym, q) {
    if (!q || !q.p || !q.date) return;
    const s = H.series[sym] || (H.series[sym] = { d: [], c: [], splits: [], ccy: q.ccy, name: q.name });
    if (!s.name && q.name) s.name = q.name;
    const n = s.d.length;
    if (n && s.d[n - 1] === q.date) s.c[n - 1] = q.p;
    else if (!n || s.d[n - 1] < q.date) { s.d.push(q.date); s.c.push(q.p); }
  }
  async function pollLive(force) {
    if (busy || !workerUrl()) return;
    if (!force && (document.hidden || !visible())) return;
    const { all } = neededSyms();
    busy = true;
    try {
      const quotes = {};
      for (let i = 0; i < all.length; i += 35) {
        const js = await getJSON(`${workerUrl()}/?y=${encodeURIComponent(all.slice(i, i + 35).join(","))}`, 15000);
        if (!js.quotes) throw new Error("OLD_WORKER");
        Object.assign(quotes, js.quotes);
      }
      live = { at: Date.now(), status: "ok", err: "", quotes };
      for (const [sym, q] of Object.entries(quotes)) mergeQuote(sym, q);
      renderAll();
    } catch (e) {
      live.status = "error"; live.err = e.message; renderAsof();
    } finally { busy = false; }
  }
  function schedule() {
    clearInterval(timer);
    timer = setInterval(() => pollLive(false), Math.max(15, +OSD.settings.sec || 30) * 1000);
  }

  // ---------------------------------------------------------------- 計算
  // 價格查詢：依日期往前找最近一筆收盤
  function makeCursor(sym) {
    const s = H.series[sym]; let i = -1;
    return d => {
      if (!s) return null;
      while (i + 1 < s.d.length && s.d[i + 1] <= d) i++;
      return i >= 0 ? s.c[i] : null;
    };
  }
  function fxOn(ccy, d) {
    if (ccy === "USD") return 1;
    const s = H.series[fxSym(ccy)]; if (!s || !s.d.length) return null;
    let lo = 0, hi = s.d.length - 1, ans = null;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (s.d[m] <= d) { ans = s.c[m]; lo = m + 1; } else hi = m - 1; }
    return ans != null ? ans : s.c[0];
  }
  const tradeFx = t => +t.fx > 0 ? +t.fx : fxOn(ccyOf(t.sym), t.date) || 1;
  const sortTrades = list => list.slice().sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 :
    ((a.type === "dep" ? 0 : a.type === "sell" ? 2 : 1) - (b.type === "dep" ? 0 : b.type === "sell" ? 2 : 1)));

  // 套用一筆交易到帳戶狀態；回傳外部資金流（入金＋、出金－）
  function applyTrade(st, t) {
    const b = st.br[t.broker] || (st.br[t.broker] = { cash: 0, accr: 0, intPaid: 0, fees: 0, div: 0, realized: 0, dep: 0 });
    const amt = +t.amount || 0;
    if (st.info && CASH_TYPES.includes(t.type)) st.info[t.id] = (t.type === "dep" || t.type === "div" ? 1 : -1) * amt;
    if (t.type === "dep") { b.cash += amt; b.dep += amt; return amt; }
    if (t.type === "wd") { b.cash -= amt; b.dep -= amt; return -amt; }
    if (t.type === "int") { b.cash -= amt; b.intPaid += amt; b.accr = Math.max(0, b.accr - amt); return 0; }
    if (t.type === "fee") { b.cash -= amt; b.fees += amt; return 0; }
    if (t.type === "div") {
      b.cash += amt; b.div += amt; b.realized += amt;
      const p = Object.values(st.pos).find(x => x.broker === t.broker && x.sym === t.sym);
      if (p) p.realized += amt;
      return 0;
    }
    const kind = (brokerById(t.broker) || {}).kind || "cash";
    const lev = kind === "etoro" ? Math.max(1, +t.lev || 1) : 1;
    let key = `${t.broker}|${t.sym}|${lev}`;
    if (t.type === "sell" && !(st.pos[key] && st.pos[key].shares > 0)) {
      // 賣出時沒填（或填錯）槓桿倍數：改對到同券商、同代號、股數最多的部位
      const alt = Object.values(st.pos).filter(x => x.broker === t.broker && x.sym === t.sym && x.shares > 0).sort((a, b) => b.shares - a.shares)[0];
      if (alt) key = alt.key;
    }
    const p = st.pos[key] || (st.pos[key] = { key, broker: t.broker, sym: t.sym, lev, shares: 0, cost: 0, costNat: 0, margin: 0, realized: 0, last: null, prev: null, tradedOn: null });
    const fx = tradeFx(t), fee = +t.fee || 0, gross = (+t.shares || 0) * (+t.price || 0) / fx;
    p.tradedOn = t.date; st.tradedSyms.add(key);
    const cash0 = b.cash;
    if (t.type === "buy") {
      p.shares += +t.shares; p.cost += gross + fee; p.costNat += (+t.shares) * (+t.price); p.margin += (gross + fee) / lev;
      b.cash -= (gross + fee) / lev;
      if (p.last == null) p.last = +t.price;
      st.feesTrade += fee;
    } else if (t.type === "sell") {
      const sh = Math.min(+t.shares, p.shares); if (!(sh > 0)) return 0;
      const f = sh / p.shares, proceeds = sh * (+t.price) / fx;
      const r = proceeds - p.cost * f - fee;
      b.cash += p.margin * f + proceeds - p.cost * f - fee;
      p.realized += r; b.realized += r;
      p.shares -= sh; p.cost -= p.cost * f; p.costNat -= p.costNat * f; p.margin -= p.margin * f;
      if (p.shares < 1e-9) { p.shares = 0; p.cost = 0; p.costNat = 0; p.margin = 0; }
      st.feesTrade += fee;
    }
    if (st.info) st.info[t.id] = b.cash - cash0;
    return 0;
  }

  // 依「現金餘額（對帳單）」推算期初資金
  function openingAdjust(brokerIds) {
    const adj = {};
    for (const id of brokerIds) {
      const b = brokerById(id);
      if (!b || b.cashBal === "" || b.cashBal == null || !b.cashAsOf) continue;
      const list = sortTrades(OSD.trades.filter(t => t.broker === id));
      if (!list.length) continue;
      const st = { br: {}, pos: {}, tradedSyms: new Set(), feesTrade: 0 };
      const splitEv = splitEvents(list.map(t => t.sym).filter(Boolean));
      let si = 0;
      for (const t of list) {
        if (t.date > b.cashAsOf) break;
        while (si < splitEv.length && splitEv[si].date <= t.date) applySplit(st, splitEv[si++]);
        applyTrade(st, t);
      }
      const cash = st.br[id] ? st.br[id].cash : 0;
      const a = +b.cashBal - cash;
      if (Math.abs(a) > 0.005) adj[id] = { date: list[0].date, amount: a };
    }
    return adj;
  }
  function splitEvents(syms) {
    const ev = [];
    for (const sym of new Set(syms)) for (const sp of (H.series[sym] && H.series[sym].splits) || []) ev.push({ sym, date: sp.date, ratio: sp.ratio });
    return ev.sort((a, b) => a.date < b.date ? -1 : 1);
  }
  function applySplit(st, ev) {
    for (const p of Object.values(st.pos)) if (p.sym === ev.sym && p.shares > 0) p.shares *= ev.ratio;
  }

  function compute(brokerIds, timeline) {
    const ids = new Set(brokerIds);
    const adj = openingAdjust(brokerIds);
    const list = sortTrades(OSD.trades.filter(t => ids.has(t.broker)));
    for (const [id, a] of Object.entries(adj)) list.unshift({ id: "_open_" + id, broker: id, date: a.date, type: a.amount >= 0 ? "dep" : "wd", amount: Math.abs(a.amount), synthetic: true });
    const sorted = sortTrades(list);
    const syms = [...new Set(sorted.filter(t => t.sym).map(t => t.sym))];

    // 時間軸：大盤與持股的交易日聯集；交易日期若超過最後一筆報價，補上該日
    const dset = new Set();
    for (const s of [BENCH.spx, BENCH.ndx, ...syms]) for (const d of (H.series[s] && H.series[s].d) || []) dset.add(d);
    for (const d of timeline || []) dset.add(d);   // 單一券商與「全部」用同一條時間軸，今日損益才對得上同一天
    let dates = [...dset].sort();
    const lastD = dates[dates.length - 1] || "";
    for (const t of sorted) if (t.date > lastD) dset.add(t.date);
    dates = [...dset].sort();

    const byDay = {}; let di = 0;
    for (const t of sorted) {
      while (di < dates.length && dates[di] < t.date) di++;
      if (di < dates.length) (byDay[dates[di]] = byDay[dates[di]] || []).push(t);
    }
    let firstIdx = sorted.length ? dates.findIndex(d => d >= sorted[0].date) : dates.length;
    if (firstIdx < 0) firstIdx = dates.length;
    const spxC = makeCursor(BENCH.spx), ndxC = makeCursor(BENCH.ndx);
    const spxDays = new Set((H.series[BENCH.spx] || { d: [] }).d), ndxDays = new Set((H.series[BENCH.ndx] || { d: [] }).d);
    const cur = Object.fromEntries(syms.map(s => [s, makeCursor(s)]));
    const splitEv = splitEvents(syms); let si = 0;
    const st = { br: {}, pos: {}, tradedSyms: new Set(), feesTrade: 0, info: {} };
    for (const id of brokerIds) st.br[id] = { cash: 0, accr: 0, intPaid: 0, fees: 0, div: 0, realized: 0, dep: 0 };
    const rows = [];
    let prevEq = 0, cum = 0, twr = 0, prevDate = null, spx0 = null, ndx0 = null;
    const trackFrom = OSD.settings.trackFrom;

    for (let i = 0; i < dates.length; i++) {
      const d = dates[i];
      const spx = spxC(d), ndx = ndxC(d);
      if (spx0 == null && spx != null) spx0 = spx;
      if (ndx0 == null && ndx != null) ndx0 = ndx;
      const pr = rows[rows.length - 1];
      const bench = { spx, ndx, spxCum: spx && spx0 ? spx / spx0 - 1 : null, ndxCum: ndx && ndx0 ? ndx / ndx0 - 1 : null,
        spxChg: spxDays.has(d) && spx && pr && pr.spx ? spx / pr.spx - 1 : null, ndxChg: ndxDays.has(d) && ndx && pr && pr.ndx ? ndx / pr.ndx - 1 : null };
      if (i < firstIdx) { rows.push({ d, pre: true, eq: null, pnl: null, ret: null, cum: null, twr: null, notes: [], ...bench }); continue; }

      // 利息估算：前一日的借款 × 年利率 × 日曆天數 ÷ 365
      if (prevDate) {
        const days = Math.max(0, Math.round((Date.parse(d) - Date.parse(prevDate)) / 864e5));
        for (const id of brokerIds) {
          const b = st.br[id], bk = brokerById(id);
          if (b.borrowed > 0 && bk && +bk.rate > 0) b.accr += b.borrowed * (+bk.rate) * days / 365;
        }
      }
      while (si < splitEv.length && splitEv[si].date <= d) applySplit(st, splitEv[si++]);
      for (const p of Object.values(st.pos)) { p.prev = p.lastUSD != null ? p.lastUSD : null; p.prevNat = p.last; }
      st.tradedSyms = new Set();
      let flow = 0, depIn = 0;
      const notes = [];
      for (const t of byDay[d] || []) {
        const f = applyTrade(st, t); flow += f; if (f > 0) depIn += f;
        if (t.synthetic) notes.push(`${bname(t.broker)} 期初資金 ${sgnU(t.type === "dep" ? +t.amount : -t.amount, 0)}`);
        else notes.push(`${bname(t.broker)} ${TYPE_ZH[t.type]}${t.sym ? " " + t.sym : ""}${t.shares && !CASH_TYPES.includes(t.type) ? " " + fmt(+t.shares, +t.shares % 1 ? 2 : 0) : t.amount ? " " + fmtU(+t.amount) : ""}`);
      }
      // 估值
      const perB = {};
      for (const id of brokerIds) perB[id] = { mv: 0, cost: 0, margin: 0, lev: 0, levCost: 0, levMargin: 0 };
      for (const p of Object.values(st.pos)) {
        const px = cur[p.sym] ? cur[p.sym](d) : null;
        if (px != null) p.last = px;
        const fx = fxOn(seriesCcy(p.sym), d) || 1;
        p.lastUSD = p.last != null ? p.last / fx : null;
        if (!(p.shares > 0) || p.lastUSD == null) continue;
        p.mv = p.shares * p.lastUSD;
        const a = perB[p.broker];
        a.mv += p.mv; a.cost += p.cost; a.margin += p.margin;
        if (p.lev > 1) { a.levCost += p.cost; a.levMargin += p.margin; }
      }
      let eq = 0, mv = 0, borrowed = 0, maintReq = 0;
      for (const id of brokerIds) {
        const b = st.br[id], a = perB[id], kind = (brokerById(id) || {}).kind || "cash";
        b.mv = a.mv; b.eq = b.cash + a.margin + (a.mv - a.cost) - b.accr;
        b.borrowed = Math.max(0, -b.cash) + (a.levCost - a.levMargin);
        b.maintReq = kind === "ib" ? (+(brokerById(id) || {}).maint || 0) * a.mv : kind === "etoro" ? a.levMargin : 0;
        eq += b.eq; mv += a.mv; borrowed += b.borrowed; maintReq += b.maintReq;
      }
      const pnl = eq - prevEq - flow;
      const denom = prevEq + depIn;
      const ret = denom > 0 ? pnl / denom : 0;
      const tracking = !trackFrom || d >= trackFrom;
      if (tracking) { twr = (1 + twr) * (1 + ret) - 1; cum += pnl; }
      rows.push({ d, eq, mv, borrowed, maintReq, flow, notes, ...bench,
        pnl: tracking ? pnl : null, ret: tracking ? ret : null, cum: tracking ? cum : null, twr: tracking ? twr : null });
      prevEq = eq; prevDate = d;
    }

    // 持股
    const lastRow = rows[rows.length - 1];
    const lastDate = lastRow ? lastRow.d : null;
    const holdings = Object.values(st.pos).filter(p => p.shares > 0).map(p => {
      const kind = (brokerById(p.broker) || {}).kind || "cash";
      const ccy = seriesCcy(p.sym), mvv = p.mv != null ? p.mv : p.shares * (p.lastUSD || 0);
      const avgNat = p.costNat / p.shares;
      const traded = p.tradedOn === lastDate;
      const dayPnl = !traded && p.prev != null && p.lastUSD != null ? p.shares * (p.lastUSD - p.prev) : null;
      const s = H.series[p.sym];
      const prevNat = traded ? null : p.prevNat, lastNat = p.last;
      const liq = kind === "etoro" && p.lev > 1 ? avgNat * (1 - 1 / p.lev) : null;
      return { key: p.key, broker: p.broker, sym: p.sym, name: symName(p.sym), ccy, lev: p.lev, kind, shares: p.shares,
        avgNat, last: lastNat, dayPct: prevNat ? lastNat / prevNat - 1 : null, dayPnl,
        mv: mvv, cost: p.cost, margin: p.margin, unreal: mvv - p.cost, unrealPct: p.cost ? (mvv - p.cost) / p.cost : null,
        ownPct: p.lev > 1 && p.margin ? (mvv - p.cost) / p.margin : null,
        liq, liqDist: liq != null && lastNat ? (lastNat - liq) / lastNat : null, missing: !s || !s.d.length };
    });
    const totalMV = holdings.reduce((x, h) => x + h.mv, 0);
    holdings.forEach(h => h.w = totalMV ? h.mv / totalMV : 0);
    const brs = Object.fromEntries(brokerIds.map(id => [id, st.br[id]]));
    const sum = k => Object.values(brs).reduce((x, b) => x + (b[k] || 0), 0);
    return { dates, rows, holdings, totalMV, br: brs, lastDate,
      unreal: holdings.reduce((x, h) => x + h.unreal, 0), realized: sum("realized"), div: sum("div"),
      intPaid: sum("intPaid"), fees: sum("fees"), accr: sum("accr"), feesTrade: st.feesTrade, adj, info: st.info };
  }

  // ---------------------------------------------------------------- 畫面
  function scopeIds() { return scope === "all" ? OSD.brokers.map(b => b.id) : OSD.brokers.some(b => b.id === scope) ? [scope] : OSD.brokers.map(b => b.id); }

  function renderScope() {
    if (scope !== "all" && !OSD.brokers.some(b => b.id === scope)) scope = "all";
    $("#osScope").innerHTML = `<button data-b="all" class="${scope === "all" ? "on" : ""}">全部</button>` +
      OSD.brokers.map(b => `<button data-b="${b.id}" class="${scope === b.id ? "on" : ""}">${esc(b.name)}</button>`).join("");
    $("#osScopeHint").textContent = "金額單位：美元";
  }
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function renderAsof() {
    const el = $("#osAsof");
    const last = R && R.lastDate;
    let txt = `資料日期 <b class="num">${last || "—"}</b>`;
    if (live.status === "ok") {
      const t = new Date(live.at).toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
      txt = `<span class="livebadge"><i></i>即時報價</span> 更新於 <b class="num">${t}</b>（台灣時間）　·　${txt}`;
    } else if (live.status === "error") txt += `<span class="livenote" title="${esc(live.err)}">・即時報價連線失敗，稍後重試</span>`;
    if (!workerUrl()) txt += `<span class="livenote">・<a id="osSetup">設定即時報價網址</a></span>`;
    el.innerHTML = txt;
  }

  function marginCell(b, kind, row) {
    if (kind === "ib") {
      if (!b.maintReq) return { ratio: null, txt: "—", tone: "" };
      const r = b.eq / b.maintReq, el = b.eq - b.maintReq;
      return { ratio: r, el, tone: el < 0 ? "up" : r < 1.3 ? "warn" : "", txt: `${(r * 100).toFixed(0)}%` };
    }
    if (kind === "etoro") {
      const lev = R.holdings.filter(h => h.broker === row && h.liqDist != null);
      const worst = lev.length ? Math.min(...lev.map(h => h.liqDist)) : null;
      if (!b.maintReq) return { ratio: null, txt: "—", tone: "", worst };
      const r = b.eq / b.maintReq;
      return { ratio: r, worst, tone: worst != null && worst < 0.1 ? "up" : worst != null && worst < 0.2 ? "warn" : "", txt: `${(r * 100).toFixed(0)}%` };
    }
    return { ratio: null, txt: "—", tone: "" };
  }

  function renderKPIs() {
    const last = R.rows[R.rows.length - 1], k = [];
    const has = OSD.trades.some(t => scopeIds().includes(t.broker));
    if (has && last && !last.pre) {
      k.push(`<div class="kpi"><div class="l">今日損益 <span class="hint">${last.d.slice(5).replace("-", "/")}</span></div><div class="v num ${cls(last.pnl)}">${sgnU(last.pnl)}</div><div class="d num ${cls(last.ret)}">${pct(last.ret)}</div></div>`);
      k.push(`<div class="kpi"><div class="l">累積損益${OSD.settings.trackFrom ? `（${OSD.settings.trackFrom.slice(5).replace("-", "/")} 起）` : ""}</div><div class="v num ${cls(last.cum)}">${sgnU(last.cum)}</div><div class="d">報酬率 <span class="num ${cls(last.twr)}">${pct(last.twr)}</span></div></div>`);
      k.push(`<div class="kpi"><div class="l">淨值</div><div class="v num">${fmtU(last.eq)}</div><div class="d num">持股市值 ${fmtU(R.totalMV, 0)}</div><div class="d">${R.holdings.length} 檔部位</div></div>`);
      k.push(`<div class="kpi"><div class="l">未實現 / 已實現</div><div class="v num ${cls(R.unreal)}" style="font-size:18px">${sgnU(R.unreal)}</div><div class="d num ${cls(R.realized)}">已實現 ${sgnU(R.realized)}</div>${R.intPaid + R.fees + R.accr > 0.5 ? `<div class="d num">利息與費用 -${fmtU(R.intPaid + R.fees + R.accr)}</div>` : ""}</div>`);
      // 保證金：選單一券商時顯示該券商；全部時顯示最緊的一家
      // 風險分數：IB 用緩衝（超額流動性 ÷ 淨值），eToro 用最近平倉距離；越小越危險
      const ids = scopeIds().filter(id => R.br[id] && R.br[id].borrowed > 0.005);
      let pick = null;
      for (const id of ids) {
        const bk = brokerById(id), b = R.br[id], mc = marginCell(b, bk.kind, id);
        const score = bk.kind === "ib" && b.maintReq ? (b.eq - b.maintReq) / Math.max(b.eq, 1e-9) : bk.kind === "etoro" && mc.worst != null ? mc.worst : null;
        if (score == null) continue;
        if (!pick || score < pick.score) pick = { id, bk, mc, score };
      }
      const borrowed = ids.reduce((x, id) => x + R.br[id].borrowed, 0);
      if (pick || borrowed > 0) {
        let body = `<div class="v num">${fmtU(borrowed, 0)}</div>`;
        if (pick && pick.bk.kind === "ib") body += `<div class="d ${pick.mc.tone}">${scope === "all" ? esc(pick.bk.name) + " " : ""}維持率 <b class="num">${pick.mc.txt}</b>${pick.mc.el < 0 ? " ⚠ 已低於維持保證金" : pick.mc.tone ? " ⚠ 接近追繳" : ""}</div><div class="d num">超額流動性 ${fmtU(pick.mc.el, 0)}</div>`;
        else if (pick && pick.bk.kind === "etoro") body += `<div class="d ${pick.mc.tone}">${scope === "all" ? esc(pick.bk.name) + " " : ""}淨值／保證金 <b class="num">${pick.mc.txt}</b></div>${pick.mc.worst != null ? `<div class="d num ${pick.mc.tone}">最近平倉距離 ${(pick.mc.worst * 100).toFixed(1)}%</div>` : ""}`;
        k.push(`<div class="kpi" style="border-color:${pick && pick.mc.tone === "up" ? "var(--up)" : pick && pick.mc.tone === "warn" ? "#c98500" : "var(--border)"}"><div class="l">槓桿借款</div>${body}</div>`);
      }
    }
    for (const [key, label] of [["spx", "S&P 500"], ["ndx", "那斯達克"]]) {
      // 大盤顯示自己最近一個交易日的漲跌（亞洲盤時段美股還沒開，不會顯示 0%）
      const s = H.series[BENCH[key]], n = s ? s.d.length : 0;
      const v = n ? s.c[n - 1] : null, prev = n > 1 ? s.c[n - 2] : null, chg = v && prev ? v / prev - 1 : null;
      k.push(`<div class="kpi"><div class="l">${label} <span class="hint">${n ? s.d[n - 1].slice(5).replace("-", "/") : ""}</span></div><div class="v num ${cls(chg)}">${fmt(v, 2)}</div><div class="d num ${cls(chg)}">${prev ? sgn(v - prev, 2) : "—"}　${pct(chg)}</div></div>`);
    }
    $("#osKpis").innerHTML = k.join("");
  }

  function renderBrokers() {
    const ids = scopeIds();
    const rows = ids.map(id => ({ id, bk: brokerById(id), b: R.br[id], one: BR[id] })).filter(x => x.b);
    const active = rows.filter(x => x.b.mv > 0 || Math.abs(x.b.cash) > 0.005 || x.b.dep);
    $("#osBrokerCard").style.display = active.length ? "" : "none";
    if (!active.length) return;
    let html = `<thead><tr><th class="l">券商</th><th>淨值</th><th>持股市值</th><th>現金</th><th>借款／槓桿額</th><th>保證金需求</th><th>超額流動性</th><th>維持率</th><th>槓桿倍數</th><th>今日損益</th><th>累積損益</th><th>報酬率</th></tr></thead><tbody>`;
    for (const { id, bk, b, one } of active) {
      const mc = marginCell(b, bk.kind, id);
      const lr = one && one.rows[one.rows.length - 1];
      const el = bk.kind === "ib" && b.maintReq ? b.eq - b.maintReq : null;
      html += `<tr><td class="l">${esc(bk.name)}<span class="tag">${bk.kind === "ib" ? "融資" : bk.kind === "etoro" ? "槓桿部位" : "現金"}</span></td>
        <td class="num">${fmtU(b.eq)}</td><td class="num">${fmtU(b.mv)}</td><td class="num ${b.cash < 0 ? "up" : ""}">${fmtU(b.cash)}</td>
        <td class="num">${b.borrowed > 0.005 ? fmtU(b.borrowed) : "—"}</td>
        <td class="num" title="${bk.kind === "ib" ? `維持保證金 = 持股市值 × ${(bk.maint * 100).toFixed(0)}%` : bk.kind === "etoro" ? "槓桿部位的投入金額（保證金）" : ""}">${b.maintReq ? fmtU(b.maintReq) : "—"}</td>
        <td class="num ${el != null && el < 0 ? "up" : ""}">${el != null ? fmtU(el) : "—"}</td>
        <td class="num ${mc.tone}">${mc.txt}${mc.worst != null ? `<br><small>平倉距離 ${(mc.worst * 100).toFixed(1)}%</small>` : ""}</td>
        <td class="num">${b.eq > 0 && b.mv ? (b.mv / b.eq).toFixed(2) + "x" : "—"}</td>
        <td class="num ${cls(lr && lr.pnl)}">${lr && lr.pnl != null ? sgnU(lr.pnl) : "—"}</td>
        <td class="num ${cls(lr && lr.cum)}">${lr && lr.cum != null ? sgnU(lr.cum) : "—"}</td>
        <td class="num ${cls(lr && lr.twr)}">${lr && lr.twr != null ? pct(lr.twr) : "—"}</td></tr>`;
    }
    $("#osBrokerTable").innerHTML = html + "</tbody>";
    const notes = [];
    if (active.some(x => x.bk.kind === "ib")) notes.push("IB 維持率 = 淨值 ÷ 維持保證金，低於 100%（超額流動性為負）會被追繳或強制平倉；實際維持保證金依個股而定，可在「券商與設定」調整比率");
    if (active.some(x => x.bk.kind === "etoro")) notes.push("eToro 維持率 = 淨值 ÷ 槓桿部位投入金額；平倉距離 = 股價再跌多少，虧損會達到該部位的投入金額");
    const noBal = active.filter(x => x.bk.kind !== "cash" && (x.bk.cashBal === "" || x.bk.cashBal == null) && x.b.cash < 0 && !(x.b.dep > 0));
    if (noBal.length) notes.push(`⚠ ${noBal.map(x => x.bk.name).join("、")} 沒有入金紀錄也沒填現金餘額，買進的錢全部被當成借款；請到「券商與設定」填對帳單上的現金餘額`);
    $("#osBrokerHint").innerHTML = notes.join("<br>");
  }

  function rangeRows() {
    const rows = R.rows;
    if (range === "year") return rows.filter(r => r.d.slice(0, 4) === rangeYear);
    if (range === "custom") return rows.filter(r => (!rangeFrom || r.d >= rangeFrom) && (!rangeTo || r.d <= rangeTo));
    if (range === "all") return rows;
    if (range === "ytd") { const y = (R.lastDate || "").slice(0, 4); return rows.filter(r => r.d >= y + "-01-01"); }
    return rows.slice(-(+range));
  }
  function rebased(rows) {
    if (!rows.length) return { p: [], spx: [], ndx: [] };
    let b = rows[0];
    if (range === "year" || range === "ytd") { const i0 = R.rows.indexOf(rows[0]); if (i0 > 0) b = R.rows[i0 - 1]; }
    const pb = b.twr != null ? 1 + b.twr : 1, sb = 1 + (b.spxCum || 0), nb = 1 + (b.ndxCum || 0);
    return {
      p: rows.map(r => r.twr == null ? null : ((1 + r.twr) / pb - 1) * 100),
      spx: rows.map(r => r.spxCum == null ? null : ((1 + r.spxCum) / sb - 1) * 100),
      ndx: rows.map(r => r.ndxCum == null ? null : ((1 + r.ndxCum) / nb - 1) * 100),
    };
  }

  function renderCharts() {
    if (!R) return;
    const rows = rangeRows(), labels = rows.map(r => r.d.slice(5)), rb = rebased(rows);
    const years = [...new Set(R.rows.map(r => r.d.slice(0, 4)))].sort().reverse();
    const ys = $("#osYearSel");
    if (ys.dataset.opts !== years.join()) { ys.innerHTML = `<option value="">年份</option>` + years.map(y => `<option value="${y}">${y} 年</option>`).join(""); ys.dataset.opts = years.join(); }
    ys.value = range === "year" ? rangeYear : ""; ys.classList.toggle("on", range === "year");
    document.querySelectorAll("#osRange button").forEach(b => b.classList.toggle("on", b.dataset.r === range));
    const allD = R.rows.map(r => r.d);
    ["#osFrom", "#osTo"].forEach(id => { $(id).min = allD[0] || ""; $(id).max = allD[allD.length - 1] || ""; });
    $("#osFrom").value = rows.length ? rows[0].d : ""; $("#osTo").value = rows.length ? rows[rows.length - 1].d : "";
    const lastOf = a => { for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return a[i]; return null; };
    const sp = v => v == null ? "—" : `<b class="num ${cls(v)}">${v > 0 ? "+" : ""}${v.toFixed(2)}%</b>`;
    const hasP = OSD.trades.some(t => scopeIds().includes(t.broker));
    $("#osCumSummary").innerHTML = rows.length ? `<span>${range === "year" ? `<b>${rangeYear} 年</b>・` : ""}${rows[0].d} ～ ${rows[rows.length - 1].d}・${rows.length} 個交易日</span>` +
      (hasP ? `<span class="${hidden.has("p") ? "off" : ""}">我的持股 ${sp(lastOf(rb.p))}</span>` : "") +
      `<span class="${hidden.has("spx") ? "off" : ""}">S&amp;P 500 ${sp(lastOf(rb.spx))}</span><span class="${hidden.has("ndx") ? "off" : ""}">那斯達克 ${sp(lastOf(rb.ndx))}</span>` : "";
    $("#osLegend").firstElementChild.style.display = hasP ? "" : "none";
    $("#osLegendP").textContent = `我的海外持股${scope === "all" ? "" : "・" + bname(scope)}（時間加權，${OSD.settings.trackFrom ? OSD.settings.trackFrom.replace(/-/g, "/") + " 起算" : "從第一筆交易起算"}）`;
    document.querySelectorAll("#osLegend button").forEach(b => b.setAttribute("aria-pressed", String(!hidden.has(b.dataset.s))));
    const line = { borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, tension: 0.15, spanGaps: true };
    const ds = [];
    if (hasP) ds.push({ ...line, key: "p", hidden: hidden.has("p"), label: "我的持股", data: rb.p, borderColor: css("--s1"), backgroundColor: css("--s1") });
    ds.push({ ...line, key: "spx", hidden: hidden.has("spx"), label: "S&P 500", data: rb.spx, borderColor: css("--s2"), backgroundColor: css("--s2") });
    ds.push({ ...line, key: "ndx", hidden: hidden.has("ndx"), label: "那斯達克", data: rb.ndx, borderColor: css("--s3"), backgroundColor: css("--s3") });
    const o1 = baseOpts(v => v.toFixed(1) + "%");
    o1.plugins.tooltip.callbacks = { title: it => rows[it[0].dataIndex].d, label: c => ` ${c.dataset.label}  ${c.parsed.y == null ? "—" : (c.parsed.y > 0 ? "+" : "") + c.parsed.y.toFixed(2) + "%"}` };
    charts.cum && charts.cum.destroy();
    charts.cum = new Chart($("#osCumChart"), { type: "line", data: { labels, datasets: ds }, options: o1 });
    const up = css("--up"), dn = css("--down");
    const o2 = baseOpts(v => (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString());
    o2.plugins.tooltip.callbacks = { title: it => rows[it[0].dataIndex].d, label: c => { const r = rows[c.dataIndex]; return [` 損益 ${sgnU(r.pnl)}（${pct(r.ret)}）`, ` 累積 ${sgnU(r.cum)}`].concat(r.notes.length ? [" " + r.notes.join("、")] : []); } };
    charts.pnl && charts.pnl.destroy();
    charts.pnl = new Chart($("#osPnlChart"), { type: "bar", data: { labels, datasets: [{ label: "每日損益", data: rows.map(r => r.pnl), backgroundColor: rows.map(r => r.pnl >= 0 ? up : dn), borderRadius: 3, maxBarThickness: 14, categoryPercentage: 0.9, barPercentage: 0.9 }] }, options: o2 });
    $("#osPnlChart").closest(".card").style.display = hasP ? "" : "none";
  }

  const HOLD_COLS = [
    { k: "broker", t: "券商", l: true, v: x => bname(x.broker), text: true, all: true },
    { k: "sym", t: "代號", l: true, v: x => x.sym, text: true },
    { k: "name", t: "名稱", l: true, v: x => x.name || "", text: true },
    { k: "shares", t: "股數", v: x => x.shares },
    { k: "lev", t: "槓桿", v: x => x.lev, lev: true },
    { k: "avgNat", t: "均價", v: x => x.avgNat },
    { k: "last", t: "現價", v: x => x.last },
    { k: "dayPct", t: "漲跌", v: x => x.dayPct },
    { k: "dayPnl", t: "今日損益", v: x => x.dayPnl },
    { k: "mv", t: "市值", v: x => x.mv },
    { k: "unreal", t: "未實現損益", v: x => x.unreal },
    { k: "unrealPct", t: "報酬率", v: x => x.unrealPct },
    { k: "margin", t: "保證金", v: x => x.lev > 1 ? x.margin : null, lev: true },
    { k: "ownPct", t: "保證金報酬", v: x => x.ownPct, lev: true },
    { k: "liqDist", t: "距平倉", v: x => x.liqDist, lev: true },
    { k: "w", t: "權重", v: x => x.w },
  ];
  function renderHoldings() {
    const hasLev = R.holdings.some(h => h.lev > 1);
    const cols = HOLD_COLS.filter(c => (!c.lev || hasLev) && (!c.all || scope === "all"));
    if (!R.holdings.length) {
      $("#osHoldTable").innerHTML = `<tr><td class="l" style="color:var(--text-2);white-space:normal">目前沒有海外持股。到「交易紀錄」新增買進，或在「券商與設定」用 CSV 一次匯入。</td></tr>`;
      $("#osHoldHint").textContent = ""; return;
    }
    const col = cols.find(c => c.k === holdSort.key) || cols.find(c => c.k === "mv");
    const list = R.holdings.slice().sort((a, b) => {
      const va = col.v(a), vb = col.v(b);
      if (va == null && vb == null) return 0; if (va == null) return 1; if (vb == null) return -1;
      return (col.text ? String(va).localeCompare(String(vb), "zh-Hant") : va - vb) * holdSort.dir;
    });
    const cell = (c, x) => {
      switch (c.k) {
        case "broker": return `<td class="l">${esc(bname(x.broker))}</td>`;
        case "sym": return `<td class="l mono">${x.sym}</td>`;
        case "name": return `<td class="l">${esc(x.name || "")}${x.missing ? '<span class="tag">無報價</span>' : ""}</td>`;
        case "shares": return `<td class="num">${fmt(x.shares, x.shares % 1 ? 4 : 0)}</td>`;
        case "lev": return `<td class="num">${x.lev > 1 ? x.lev + "x" : "—"}</td>`;
        case "avgNat": return `<td class="num">${fmtP(x.avgNat, x.ccy)}</td>`;
        case "last": return `<td class="num">${fmtP(x.last, x.ccy)}${x.ccy !== "USD" ? `<span class="ccy">${x.ccy}</span>` : ""}</td>`;
        case "dayPct": return `<td class="num ${cls(x.dayPct)}">${pct(x.dayPct)}</td>`;
        case "dayPnl": return `<td class="num ${cls(x.dayPnl)}" title="${x.dayPnl == null ? "當天有交易，不計今日損益" : ""}">${x.dayPnl == null ? "—" : sgnU(x.dayPnl)}</td>`;
        case "mv": return `<td class="num">${fmtU(x.mv)}</td>`;
        case "unreal": return `<td class="num ${cls(x.unreal)}">${sgnU(x.unreal)}</td>`;
        case "unrealPct": return `<td class="num ${cls(x.unrealPct)}">${pct(x.unrealPct)}</td>`;
        case "margin": return `<td class="num">${x.lev > 1 ? fmtU(x.margin) : "—"}</td>`;
        case "ownPct": return `<td class="num ${x.ownPct != null ? cls(x.ownPct) : ""}">${x.ownPct != null ? pct(x.ownPct) : "—"}</td>`;
        case "liqDist": return `<td class="num ${x.liqDist != null && x.liqDist < 0.1 ? "risk-hi" : x.liqDist != null && x.liqDist < 0.2 ? "warn" : ""}" title="${x.liq != null ? "平倉價約 " + fmtP(x.liq, x.ccy) : ""}">${x.liqDist != null ? (x.liqDist * 100).toFixed(1) + "%" : "—"}</td>`;
        case "w": return `<td class="num">${(x.w * 100).toFixed(1)}%</td>`;
      }
      return "<td></td>";
    };
    let html = `<thead><tr>${cols.map(c => { const on = c.k === col.k; return `<th class="sortable${c.l ? " l" : ""}${on ? " on" : ""}" data-sort="${c.k}" title="點選排序">${c.t}<span class="arr">${on ? (holdSort.dir > 0 ? "▲" : "▼") : "↕"}</span></th>`; }).join("")}</tr></thead><tbody>`;
    for (const x of list) html += `<tr>${cols.map(c => cell(c, x)).join("")}</tr>`;
    const dayAll = list.reduce((s, x) => s + (x.dayPnl || 0), 0), cost = list.reduce((s, x) => s + x.cost, 0);
    const foot = cols.map(c => c.k === "dayPnl" ? `<th class="num ${cls(dayAll)}">${sgnU(dayAll)}</th>` : c.k === "mv" ? `<th class="num">${fmtU(R.totalMV)}</th>` :
      c.k === "unreal" ? `<th class="num ${cls(R.unreal)}">${sgnU(R.unreal)}</th>` : c.k === "unrealPct" ? `<th class="num ${cls(R.unreal)}">${pct(cost ? R.unreal / cost : null)}</th>` :
      c.k === "w" ? "<th>100%</th>" : c === cols[0] ? `<th class="l">合計</th>` : "<th></th>").join("");
    $("#osHoldTable").innerHTML = html + `</tbody><tfoot><tr>${foot}</tr></tfoot>`;
    $("#osHoldHint").textContent = `均價為原幣、不含手續費；市值與損益以美元計（含匯率損益）・已實現（含股利）${sgnU(R.realized)}・交易手續費 ${fmtU(R.feesTrade)}` + (R.intPaid ? `・已付利息 ${fmtU(R.intPaid)}` : "") + (R.accr > 0.5 ? `・應計利息 ${fmtU(R.accr)}` : "");
  }

  function renderDaily() {
    let html = `<thead><tr><th class="l">日期</th><th>淨值</th><th>持股市值</th><th>借款</th><th>當日損益</th><th>當日報酬</th><th>累積損益</th><th>累積報酬</th><th>S&amp;P 500</th><th>那斯達克</th><th class="l">交易</th></tr></thead><tbody>`;
    for (const r of R.rows.slice().reverse()) {
      html += `<tr><td class="l mono">${r.d}</td><td class="num">${fmtU(r.eq)}</td><td class="num">${fmtU(r.mv, 0)}</td><td class="num">${r.borrowed > 0.5 ? fmtU(r.borrowed, 0) : "—"}</td>
        <td class="num ${cls(r.pnl)}">${sgnU(r.pnl)}</td><td class="num ${cls(r.ret)}">${pct(r.ret)}</td><td class="num ${cls(r.cum)}">${sgnU(r.cum)}</td><td class="num ${cls(r.twr)}">${pct(r.twr)}</td>
        <td class="num ${cls(r.spxChg)}">${r.spxChg == null && r.pre !== true && r.spx ? "<span class='hint'>休市</span>" : fmt(r.spx, 2) + ` <small>${pct(r.spxChg)}</small>`}</td><td class="num ${cls(r.ndxChg)}">${r.ndxChg == null && r.pre !== true && r.ndx ? "<span class='hint'>休市</span>" : fmt(r.ndx, 2) + ` <small>${pct(r.ndxChg)}</small>`}</td>
        <td class="l" style="color:var(--text-2)">${esc(r.notes.join("、"))}</td></tr>`;
    }
    $("#osDailyTable").innerHTML = html + "</tbody>";
  }

  function renderTrades() {
    const ids = new Set(scopeIds());
    const list = OSD.trades.filter(t => ids.has(t.broker)).sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
    $("#osTradeCount").textContent = list.length ? `${list.length} 筆` : "";
    let html = `<thead><tr><th class="l">日期</th><th class="l">券商</th><th class="l">類別</th><th class="l">代號</th><th class="l">名稱</th><th>股數</th><th>價格</th><th>槓桿</th><th>手續費</th><th>現金變動</th><th></th></tr></thead><tbody>`;
    for (const t of list) {
      const bk = brokerById(t.broker) || { kind: "cash" };
      const cash = R && R.info && R.info[t.id] != null ? R.info[t.id] : null;
      html += `<tr><td class="l mono">${t.date}</td><td class="l">${esc(bname(t.broker))}</td><td class="l ${t.type === "buy" ? "up" : t.type === "sell" ? "down" : ""}">${TYPE_ZH[t.type]}</td>
        <td class="l mono">${t.sym || ""}</td><td class="l">${esc(t.sym ? symName(t.sym) : "")}</td>
        <td class="num">${t.shares ? fmt(+t.shares, +t.shares % 1 ? 4 : 0) : "—"}</td>
        <td class="num">${CASH_TYPES.includes(t.type) ? fmtU(+t.amount) : fmtP(+t.price, ccyOf(t.sym))}</td>
        <td class="num">${bk.kind === "etoro" && +t.lev > 1 ? +t.lev + "x" : "—"}</td>
        <td class="num">${+t.fee ? fmtU(+t.fee) : "—"}</td>
        <td class="num" title="${bk.kind === "etoro" && +t.lev > 1 ? "槓桿部位：買進只扣保證金，賣出退回保證金＋損益" : ""}">${cash == null ? "—" : sgnU(cash)}</td>
        <td><button class="btn sm" data-edit="${t.id}">編輯</button> <button class="btn sm danger" data-del="${t.id}">刪除</button></td></tr>`;
    }
    $("#osTradeTable").innerHTML = html + "</tbody>";
  }

  function renderBrokerEdit() {
    let html = `<thead><tr><th class="l">名稱</th><th class="l">類型</th><th>維持保證金率</th><th>融資／隔夜年利率</th><th>現金餘額（USD）</th><th>餘額日期</th><th>交易筆數</th><th></th></tr></thead><tbody>`;
    for (const b of OSD.brokers) {
      const n = OSD.trades.filter(t => t.broker === b.id).length;
      html += `<tr data-bid="${b.id}"><td class="l"><input data-k="name" value="${esc(b.name)}"></td>
        <td class="l"><select data-k="kind">${Object.entries(KIND_ZH).map(([k, v]) => `<option value="${k}" ${b.kind === k ? "selected" : ""}>${v}</option>`).join("")}</select></td>
        <td><input data-k="maint" type="number" step="0.01" min="0" max="1" value="${b.maint}" ${b.kind !== "ib" ? "disabled" : ""} title="0.25 = 25%"></td>
        <td><input data-k="rate" type="number" step="0.001" min="0" value="${b.rate}" title="0.06 = 6%"></td>
        <td><input data-k="cashBal" type="number" step="any" value="${b.cashBal ?? ""}" placeholder="例 -12000"></td>
        <td><input data-k="cashAsOf" type="date" value="${b.cashAsOf || ""}"></td>
        <td class="num">${n}</td>
        <td><button class="btn sm danger" data-delb="${b.id}" ${n ? "disabled title='有交易紀錄的券商不能刪除'" : ""}>刪除</button></td></tr>`;
    }
    $("#osBrokerEdit").innerHTML = html + "</tbody>";
    const adj = R && R.adj ? Object.entries(R.adj) : [];
    if (adj.length) $("#osBrokerEdit").insertAdjacentHTML("beforeend", `<tfoot><tr><td colspan="8" class="l hint" style="white-space:normal">依現金餘額推算的期初資金：${adj.map(([id, a]) => `${esc(bname(id))} ${sgnU(a.amount)}（${a.date}）`).join("、")}</td></tr></tfoot>`);
  }

  function renderBrokerSelect() {
    const sel = F.broker, keep = sel.value;
    sel.innerHTML = OSD.brokers.map(b => `<option value="${b.id}">${esc(b.name)}</option>`).join("");
    if (OSD.brokers.some(b => b.id === keep)) sel.value = keep;
    else if (scope !== "all") sel.value = scope;
  }

  function renderNotice(msg) {
    const n = $("#osNotice");
    if (!msg) { n.classList.add("hidden"); return; }
    n.innerHTML = msg; n.classList.remove("hidden");
  }

  function renderAll() {
    if (!visible() && !R) return;
    renderScope();
    const ids = scopeIds();
    R = compute(ids);
    BR = {};
    for (const id of ids) BR[id] = ids.length === 1 ? R : compute([id], R.dates);
    renderAsof(); renderKPIs(); renderBrokers(); renderCharts(); renderHoldings(); renderDaily(); renderTrades(); renderBrokerEdit(); renderBrokerSelect(); syncForm();
  }

  async function refresh(force) {
    if (loading) return;
    loading = true;
    renderNotice("");
    try {
      await loadHist(force);
      const errs = Object.keys(H.errors || {}).filter(s => !/=X$|\^/.test(s));
      if (errs.length) renderNotice(`找不到這些代號的報價：<b>${errs.map(esc).join("、")}</b>。請確認代號格式（美股 AAPL、港股 0700.HK、日股 7203.T、A 股 600519.SS／000001.SZ）。`);
    } catch (e) {
      if (e.message === "NO_WORKER") renderNotice(`海外股報價需要即時報價網址（Cloudflare Worker）。請到台股的 <b>設定與備份 → 即時報價網址</b> 填入，並把 Worker 程式碼更新成最新版 <span class="mono">tw-quote.js</span>。`);
      else if (e.message === "OLD_WORKER") renderNotice(`你的 Worker 還是舊版，不支援海外報價。請到 Cloudflare 把 Worker 程式碼換成最新版 <span class="mono">tw-quote.js</span> 再按 Deploy。`);
      else renderNotice(`海外報價載入失敗（${esc(e.message)}），稍後按「重新整理」再試。已輸入的交易不受影響。`);
    } finally { loading = false; }
    renderAll();
    pollLive(true);
  }

  // ---------------------------------------------------------------- 交易表單
  const F = $("#osForm");
  function syncForm() {
    const ty = F.type.value, bk = brokerById(F.broker.value) || { kind: "cash" };
    const isTrade = ty === "buy" || ty === "sell";
    const show = (f, on) => F.querySelector(`[data-of="${f}"]`).classList.toggle("hidden", !on);
    show("mkt", isTrade || ty === "div"); show("sym", isTrade || ty === "div");
    show("shares", isTrade); show("price", isTrade); show("fee", isTrade);
    show("lev", isTrade && bk.kind === "etoro");
    show("amount", !isTrade);
    const sym = normSym(F.sym.value, F.mkt.value), ccy = ccyOf(sym);
    show("fx", isTrade && ccy !== "USD");
    $("#osCcy").textContent = ccy;
    if (!(F.querySelector('[data-of="sym"]').classList.contains("hidden"))) $("#osSymName").textContent = sym ? `${sym}${symName(sym) ? " " + symName(sym) : ""}` : "";
    else $("#osSymName").textContent = "";
    F.sym.placeholder = { US: "AAPL", HK: "0700", JP: "7203", CN: "600519" }[F.mkt.value];
    const sh = +F.shares.value, px = +F.price.value;
    if (isTrade && sh > 0 && px > 0) {
      const fx = +F.fx.value > 0 ? +F.fx.value : fxOn(ccy, F.date.value || todayTW()) || null;
      const lev = bk.kind === "etoro" ? Math.max(1, +F.lev.value || 1) : 1, fee = +F.fee.value || 0;
      const gross = fx ? sh * px / fx : null;
      $("#osPreview").textContent = gross == null ? `成交金額 ${fmtP(sh * px, ccy)}（匯率載入後換算美元）` :
        `成交金額 ${ccy !== "USD" ? fmtP(sh * px, ccy) + " ≈ " : ""}${fmtU(gross)}${ccy !== "USD" ? `（1 USD = ${fmt(fx, 4)} ${ccy}）` : ""}` +
        (ty === "buy" ? (lev > 1 ? `・槓桿 ${lev}x，投入保證金 ${fmtU((gross + fee) / lev)}・平倉價約 ${fmtP(px * (1 - 1 / lev), ccy)}` : bk.kind === "ib" ? "・現金不足的部分會成為融資借款" : "") : "");
    } else $("#osPreview").textContent = "";
  }
  let symTimer = null;
  F.addEventListener("input", e => {
    syncForm();
    if (e.target.name === "sym" || e.target.name === "mkt") {
      clearTimeout(symTimer);
      symTimer = setTimeout(async () => {
        const sym = normSym(F.sym.value, F.mkt.value);
        if (!sym || symName(sym) || !workerUrl()) return;
        try {
          const js = await getJSON(`${workerUrl()}/?y=${encodeURIComponent(sym)}`, 10000);
          const q = js.quotes && js.quotes[sym];
          if (q) { live.quotes[sym] = q; $("#osSymName").textContent = `${sym} ${q.name || ""}・現價 ${fmtP(q.p, q.ccy)}`; }
          else if (js.quotes) $("#osSymName").textContent = "⚠ 找不到這個代號";
        } catch { /* 查不到名稱不影響輸入 */ }
      }, 600);
    }
  });
  F.addEventListener("change", syncForm);
  F.addEventListener("submit", async e => {
    e.preventDefault();
    const ty = F.type.value, isTrade = ty === "buy" || ty === "sell";
    const t = { id: editingId || uid(), date: F.date.value, broker: F.broker.value, type: ty };
    if (isTrade || ty === "div") t.sym = normSym(F.sym.value, F.mkt.value);
    if (isTrade) {
      t.shares = +F.shares.value; t.price = +F.price.value; if (+F.fee.value) t.fee = +F.fee.value;
      if ((brokerById(t.broker) || {}).kind === "etoro" && +F.lev.value > 1) t.lev = +F.lev.value;
      if (+F.fx.value > 0 && ccyOf(t.sym) !== "USD") t.fx = +F.fx.value;
      if (!t.sym) return alert("請填代號");
      if (!(t.shares > 0)) return alert("請填股數");
      if (!(t.price > 0)) return alert("請填成交價");
    } else {
      t.amount = +F.amount.value;
      if (!(t.amount > 0)) return alert("請填金額");
    }
    if (!t.date) return alert("請填日期");
    if (editingId) OSD.trades = OSD.trades.map(x => x.id === editingId ? t : x); else OSD.trades.push(t);
    save(); resetForm();
    await refresh(false);
  });
  function resetForm() {
    editingId = null;
    const keep = { date: F.date.value, type: F.type.value, broker: F.broker.value, mkt: F.mkt.value };
    F.reset();
    F.date.value = keep.date || todayTW(); F.type.value = keep.type || "buy"; F.mkt.value = keep.mkt || "US";
    if (keep.broker) F.broker.value = keep.broker;
    $("#osFormTitle").textContent = "新增交易"; $("#osSubmit").textContent = "新增"; $("#osCancelEdit").classList.add("hidden");
    syncForm();
  }
  $("#osCancelEdit").onclick = resetForm;
  $("#osTradeTable").addEventListener("click", async e => {
    const del = e.target.dataset.del, ed = e.target.dataset.edit;
    if (del && confirm("刪除這筆交易？")) { OSD.trades = OSD.trades.filter(t => t.id !== del); save(); await refresh(false); }
    if (ed) {
      const t = OSD.trades.find(x => x.id === ed); editingId = ed;
      F.date.value = t.date; F.broker.value = t.broker; F.type.value = t.type;
      F.mkt.value = t.sym ? mktOf(t.sym) : "US"; F.sym.value = t.sym || "";
      F.shares.value = t.shares ?? ""; F.price.value = t.price ?? ""; F.fee.value = t.fee ?? ""; F.lev.value = t.lev ?? "";
      F.fx.value = t.fx ?? ""; F.amount.value = t.amount ?? "";
      $("#osFormTitle").textContent = "編輯交易"; $("#osSubmit").textContent = "儲存修改"; $("#osCancelEdit").classList.remove("hidden");
      syncForm(); F.scrollIntoView({ behavior: "smooth" });
    }
  });

  // ---------------------------------------------------------------- 券商設定
  $("#osBrokerEdit").addEventListener("change", e => {
    const tr = e.target.closest("tr[data-bid]"), k = e.target.dataset.k; if (!tr || !k) return;
    const b = brokerById(tr.dataset.bid);
    let v = e.target.value;
    if (k === "maint" || k === "rate") v = Math.max(0, +v || 0);
    if (k === "cashBal") v = v === "" ? "" : +v;
    if (k === "name") v = v.trim() || b.name;
    b[k] = v;
    if (k === "cashBal" && v !== "" && !b.cashAsOf) b.cashAsOf = todayTW();
    if (k === "kind" && v === "ib" && !(b.maint > 0)) b.maint = 0.25;
    save(); renderAll();
  });
  $("#osBrokerEdit").addEventListener("click", e => {
    const id = e.target.dataset.delb; if (!id) return;
    if (OSD.trades.some(t => t.broker === id)) return;
    if (!confirm(`刪除券商「${bname(id)}」？`)) return;
    OSD.brokers = OSD.brokers.filter(b => b.id !== id); save(); renderAll();
  });
  $("#osAddBroker").onclick = () => {
    const name = prompt("券商名稱（例如 Firstrade、複委託）"); if (!name || !name.trim()) return;
    OSD.brokers.push({ id: "b" + uid(), name: name.trim(), kind: "cash", maint: 0.25, rate: 0, cashBal: "", cashAsOf: "" });
    save(); renderAll();
  };
  const SF2 = $("#osSetForm");
  SF2.trackFrom.value = OSD.settings.trackFrom || ""; SF2.sec.value = OSD.settings.sec;
  SF2.addEventListener("submit", e => {
    e.preventDefault();
    OSD.settings.trackFrom = SF2.trackFrom.value; OSD.settings.sec = Math.max(15, +SF2.sec.value || 30);
    save(); schedule(); renderAll(); alert("已儲存");
  });

  // ---------------------------------------------------------------- CSV
  const TYPE_IN = { "買": "buy", "買進": "buy", buy: "buy", "賣": "sell", "賣出": "sell", sell: "sell", "息": "div", "股利": "div", "股息": "div", div: "div",
    "入金": "dep", "存入": "dep", dep: "dep", deposit: "dep", "出金": "wd", "提領": "wd", wd: "wd", withdraw: "wd", "利息": "int", "隔夜費": "int", int: "int", interest: "int", "費用": "fee", fee: "fee" };
  $("#osCsvBtn").onclick = async () => {
    const lines = $("#osCsvIn").value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const add = [], bad = [];
    lines.forEach((ln, i) => {
      const c = ln.split(/[,\t]/).map(s => s.trim());
      const date = (c[0] || "").replace(/\//g, "-").replace(/^(\d{4})-(\d{1,2})-(\d{1,2})$/, (m, y, mo, d) => `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`);
      const bk = OSD.brokers.find(b => b.name.toLowerCase() === (c[1] || "").toLowerCase());
      const type = TYPE_IN[(c[2] || "").toLowerCase()] || TYPE_IN[c[2]];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !bk || !type) return bad.push(i + 1);
      const t = { id: uid(), date, broker: bk.id, type };
      if (type === "buy" || type === "sell") {
        t.sym = normSym(c[3], "US"); t.shares = +c[4]; t.price = +c[5];
        if (+c[6]) t.fee = +c[6];
        if (bk.kind === "etoro" && +c[7] > 1) t.lev = +c[7];
        if (!t.sym || !(t.shares > 0) || !(t.price > 0)) return bad.push(i + 1);
      } else {
        if (type === "div") t.sym = normSym(c[3], "US") || undefined;
        t.amount = +c[4];
        if (!(t.amount > 0)) return bad.push(i + 1);
      }
      add.push(t);
    });
    if (!add.length) { $("#osCsvMsg").textContent = "沒有可匯入的資料" + (bad.length ? `（第 ${bad.join(", ")} 行格式錯誤，券商名稱要和設定一致）` : ""); return; }
    OSD.trades = OSD.trades.concat(add); save();
    $("#osCsvMsg").textContent = `已匯入 ${add.length} 筆` + (bad.length ? `，第 ${bad.join(", ")} 行略過` : "");
    $("#osCsvIn").value = "";
    await refresh(false);
  };
  $("#osCsvDaily").onclick = () => {
    const h = "日期,淨值,持股市值,借款,當日損益,當日報酬%,累積損益,累積報酬%,S&P 500,那斯達克,交易\n";
    const n2 = v => v == null ? "" : v.toFixed(2), p3 = v => v == null ? "" : (v * 100).toFixed(3);
    const b = R.rows.map(r => [r.d, n2(r.eq), n2(r.mv), n2(r.borrowed), n2(r.pnl), p3(r.ret), n2(r.cum), p3(r.twr), r.spx ?? "", r.ndx ?? "", `"${r.notes.join("、")}"`].join(",")).join("\n");
    download(`海外股每日損益${scope === "all" ? "" : "_" + bname(scope)}.csv`, "\ufeff" + h + b, "text/csv");
  };

  // ---------------------------------------------------------------- 切換與事件
  function visible() { return !$("#osView").classList.contains("hidden"); }
  function setMarket(m) {
    const os = m === "os";
    document.querySelectorAll("#mkt button").forEach(b => b.classList.toggle("on", b.dataset.m === m));
    $("#twView").classList.toggle("hidden", os); $("#osView").classList.toggle("hidden", !os);
    $("#asof").classList.toggle("hidden", os); $("#osAsof").classList.toggle("hidden", !os);
    store.set(LS_MKT, m);
    if (os) { if (!R) refresh(false); else { renderAll(); pollLive(false); } }
  }
  $("#mkt").addEventListener("click", e => { const m = e.target.dataset.m; if (m) setMarket(m); });
  $("#osScope").addEventListener("click", e => {
    const b = e.target.dataset.b; if (!b || b === scope) return;
    scope = b; store.set(LS_SCOPE, b); renderAll();
  });
  $("#osTabs").addEventListener("click", e => {
    const t = e.target.dataset.ot; if (!t) return;
    document.querySelectorAll("#osTabs button").forEach(b => b.classList.toggle("on", b.dataset.ot === t));
    document.querySelectorAll("[data-op]").forEach(p => p.classList.toggle("hidden", p.dataset.op !== t));
  });
  $("#osRange").addEventListener("click", e => { const r = e.target.dataset.r; if (!r) return; range = r; renderCharts(); });
  $("#osYearSel").addEventListener("change", e => { const y = e.target.value; if (y) { range = "year"; rangeYear = y; } else range = "all"; renderCharts(); });
  const onDate = () => { let f = $("#osFrom").value, t = $("#osTo").value; if (f && t && f > t) [f, t] = [t, f]; range = "custom"; rangeFrom = f; rangeTo = t; renderCharts(); };
  $("#osFrom").addEventListener("change", onDate); $("#osTo").addEventListener("change", onDate);
  $("#osLegend").addEventListener("click", e => {
    const btn = e.target.closest("button[data-s]"); if (!btn) return;
    const k = btn.dataset.s; hidden.has(k) ? hidden.delete(k) : hidden.add(k);
    store.set(LS_HIDE, [...hidden]); renderCharts();
  });
  $("#osHoldTable").addEventListener("click", e => {
    const th = e.target.closest("th[data-sort]"); if (!th) return;
    const k = th.dataset.sort, c = HOLD_COLS.find(x => x.k === k);
    holdSort = holdSort.key === k ? { key: k, dir: -holdSort.dir } : { key: k, dir: c.text ? 1 : -1 };
    store.set(LS_SORT, holdSort); renderHoldings();
  });
  document.addEventListener("click", e => {
    if (e.target.id === "osSetup") { setMarket("tw"); document.querySelector('#tabs button[data-t="settings"]').click(); document.querySelector('#setForm [name="liveUrl"]').focus(); }
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && visible()) pollLive(false); });

  // 初始化
  renderBrokerSelect(); resetForm(); renderScope(); schedule();
  if (store.get(LS_MKT, "tw") === "os") setMarket("os");

  return {
    visible,
    reload: () => refresh(true),
    rerender: () => { if (R) renderCharts(); },
    exportData: () => OSD,
    importData: d => {
      OSD = Object.assign(DEFAULT(), d); OSD.settings = Object.assign(DEFAULT().settings, d.settings || {});
      save(); SF2.trackFrom.value = OSD.settings.trackFrom || ""; SF2.sec.value = OSD.settings.sec;
      R = null; if (visible()) refresh(false); else renderBrokerSelect();
    },
    _compute: compute, _state: () => ({ OSD, H, R, BR, live }),
  };
})();
