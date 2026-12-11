// Browser UI controller for offline DLMM research terminal.
import {Engine} from './engine.mjs';
import {normalizePosition} from './position-input.mjs';

export function mountApp(doc, E) {
  const $ = id => doc.getElementById(id), val = id => $(id).value, num = id => +val(id);
  const fmt = (x, d = 6) => (typeof x === "number" && Number.isFinite(x) ? x.toFixed(d) : "—");
  const el = (t, txt, cls) => Object.assign(doc.createElement(t),
    txt !== undefined ? { textContent: String(txt) } : {}, cls ? { className: cls } : {});
  const clear = id => ($(id).replaceChildren(), $(id)), add = (n, t, txt, cls) => n.appendChild(el(t, txt, cls));
  const json = (n, x) => add(n, "pre", JSON.stringify(x, null, 2));
  const tbl = (n, heads, rows) => {
    const tb = add(add(n, "div", undefined, "scroll"), "table"), hr = add(add(tb, "thead"), "tr");
    const body = add(tb, "tbody");
    heads.split(" ").forEach(x => add(hr, "th", x));
    rows.forEach(row => [add(body, "tr")].forEach(r => row.forEach(x => add(r, "td", x ?? "—"))));
  };
  const sec = (n, t, h, r) => (add(n, "h3", t), tbl(n, h, r));
  const met = (n, items) => {
    const a = add(n, "div", undefined, "metrics");
    for (const [l, v] of items) {
      [add(a, "div", undefined, "metric")].forEach(b => [add(b, "small", l), add(b, "strong", v)]);
    }
  };
  function chart(n, curve) {
    if (!curve?.length) return;
    const ns = "http://www.w3.org/2000/svg", svg = doc.createElementNS(ns, "svg"), navs = curve.map(c => c.nav);
    const lo = Math.min(...navs), span = Math.max(1e-9, Math.max(...navs) - lo);
    const p = doc.createElementNS(ns, "polyline");
    svg.setAttribute("viewBox", "0 0 600 150");
    const pts = navs.map((v, i) => `${15 + 570 * i / Math.max(1, navs.length - 1)},${135 - 120 * (v - lo) / span}`);
    p.setAttribute("points", pts.join(" "));
    for (const [k, v] of [["fill", "none"], ["stroke", "#6fdfbe"], ["stroke-width", "2"]]) p.setAttribute(k, v);
    [svg.append(p), n.append(svg), add(n, "small", `NAV 范围 ${fmt(lo)} – ${fmt(Math.max(...navs))} SOL`)];
  }
  let dataset = [], source = "", session = null, cursor = 0, last = null, sessionReq = null, sessionEv = [];
  const tab = id => {
    for (const k of ["opportunity", "plan", "position", "lab", "review"]) $(k).hidden = k !== id;
    for (const b of doc.querySelectorAll("[data-tab]")) b.classList.toggle("active", b.dataset.tab === id);
  };
  const rawReq = () => ({ entry: val("entry"), pool: val("pool").trim() || null, goal: val("goal"),
    meme: val("entry") === "sol" ? 0 : num("meme"), sol: num("sol"), initialPrice: num("initialPrice"),
    horizonSeconds: num("horizon"), allowDispose: $("dispose").checked });
  const posIn = () => (val("entry") !== "position" ? null : JSON.parse(val("positionBins")));
  const riskCfg = () => ({ maxLossSol: num("maxLoss"), minSolReserve: num("reserve"),
    maxInventoryRatio: num("ratio"), maxInventoryTokens: num("maxX") });
  const bridge = (p = posIn()) => (p && !Array.isArray(p) ? normalizePosition(p, rawReq(), dataset, riskCfg()) : null);
  const req = (b = bridge()) => (
    p => (p ? (Array.isArray(p) ? { ...rawReq(), positionBins: p } : b.request) : rawReq()))(posIn());
  const cfg = (b = bridge()) => b?.config ?? riskCfg();
  function observed() {
    const a = num("asof");
    if (!Number.isInteger(a) || a < 1 || a > dataset.length) throw Error("分析时点超出数据范围");
    return dataset.slice(0, a);
  }
  const guard = fn => async (...args) => {
    try {
      $("error").textContent = "";
      return await fn(...args);
    } catch (e) {
      $("error").textContent = String(e.message || e);
    }
  };
  function load(events, label) {
    if (!Array.isArray(events) || !events.length) throw Error("数据必须是非空事件数组");
    [dataset, source, session, last, cursor, sessionEv] = [events, label, null, null, 0, []];
    [$("asof").max, $("asof").value, $("dataStatus").textContent, $("progress").textContent] =
      [events.length, String(Math.min(5, events.length)), `${label} / ${events.length} 事件`, "尚未启动"];
    const p = events.find(x => x.type === "MARKET");
    if (p?.pool) $("pool").value = p.pool;
    for (const id of ["planResult", "positionResult", "labResult", "reviewResult", "opportunityResult"]) clear(id);
  }
  function plan() {
    const b = bridge(), res = E.analyzeRequest(req(b), observed(), cfg(b)), a = res.analysis, n = clear("planResult");
    tab("plan");
    met(n, [["市场状态", a.regime ?? "UNKNOWN"], ["建议", a.action.type],
      ["参考 NAV (SOL)", fmt(res.snapshot.report?.nav)], ["数据", source]]);
    add(n, "p", a.reason);
    if (b) [add(n, "h3", "整数仓位输入对账"), json(n, { status: b.evidence.status, totals: b.evidence.totals,
      slot: b.evidence.slot, fidelity: b.fidelity })];
    if (a.risk) met(n, [["已承诺 Bid SOL", fmt(a.risk.bid)], ["压力损失 SOL", fmt(a.risk.stressLoss)],
      ["风险限制", a.risk.violations.join(", ") || "未触发"]]);
    const cands = a.candidates.slice().sort((x, y) => (y.utility ?? -Infinity) - (x.utility ?? -Infinity));
    tbl(n, "动作 方案 可行 效用_SOL 预期_Alpha 预期费用 CVaR 原因", cands.map(c => [c.action.type,
      c.action.label ?? "", c.feasible ? "是" : "否", fmt(c.utility), fmt(c.expectedAlpha),
      fmt(c.expectedFee), fmt(c.cvar), c.reason ?? ""]));
    if (a.selected) {
      sec(n, "选定方案与逐 Bin 配置", "Bin MEME SOL 归一化流动性",
        a.selected.allocation.map(x => [x.id, fmt(x.x, 3), fmt(x.y), fmt(x.liquidity)]));
      sec(n, "合成预测情景", "情景 净收益_SOL 增量_Alpha 损失",
        a.selected.scenarios.map(s => [s.name, fmt(s.pnl), fmt(s.incrementalAlpha), fmt(s.loss)]));
    }
    return res;
  }
  function renderSnapshot(s, id = "positionResult") {
    const n = clear(id), r = s.report;
    last = s;
    met(n, [["状态", s.status], ["NAV SOL", fmt(r?.nav)], ["净收益 SOL", fmt(r?.pnl)],
      ["HODL Alpha SOL", fmt(r?.alpha)], ["手续费 SOL", fmt(r?.fee)], ["最大回撤", fmt(100 * s.maxDrawdown, 2) + "%"]]);
    chart(n, s.state.curve);
    if (r) met(n, [["MEME 库存", fmt(r.inventoryX, 3)], ["SOL 库存", fmt(r.inventoryY)],
      ["库存转换 SOL", fmt(r.inventory)], ["累计运营费 SOL", fmt(r.cost)],
      ["变现毛值 SOL", fmt(s.liquidation.value)], ["未处置 MEME", fmt(s.liquidation.unsoldMeme, 3)]]);
    sec(n, "Bin 库存", "Bin MEME SOL 归一化流动性",
      s.state.bins.map(b => [b.id, fmt(b.x, 3), fmt(b.y), fmt(b.liquidity)]));
    sec(n, "决策", "时间 状态 动作 理由", s.state.decisions.map(d => [d.t, d.regime, d.action.type, d.reason]));
    sec(n, "动作回执", "时间 动作 状态 理由", s.state.receipts.map(d => [d.t, d.action, d.status, d.reason ?? ""]));
    add(n, "p", `风险事件 ${s.riskBreaches} / 数据质量异常 ${s.state.quality.length}`, "sectionnote");
    if (s.state.pending) add(n, "p", "等待下一事件完成虚拟操作。");
    return n;
  }
  function review(s) {
    const n = clear("reviewResult"), r = s.report;
    if (!r) return add(n, "p", "缺少有效参考价格，禁止输出收益。");
    met(n, [["绝对净收益", fmt(r.pnl)], ["HODL Alpha", fmt(r.alpha)], ["手续费", fmt(r.fee)],
      ["库存转换", fmt(r.inventory)], ["奖励", fmt(r.reward)], ["运营成本", fmt(r.cost)],
      ["归因残差", fmt(r.residual, 10)],
      ["Markout 覆盖", r.markout.coverage == null ? "—" : fmt(r.markout.coverage * 100, 1) + "%"]]);
    chart(n, s.state.curve);
    sec(n, "收益归因", "项目 SOL", [["公平价格库存贡献", fmt(r.fair)], ["不利成交价格差", fmt(r.adverse)],
      ["缺参考价库存贡献", fmt(r.unattributed)], ["手续费", fmt(r.fee)], ["奖励", fmt(r.reward)],
      ["运营成本", fmt(r.cost)], ["外部资金流", fmt(r.externalFlows)]]);
    sec(n, "成交账本", "事件 时间 Bin 类型 MEME_Δ 成交价 费_X 费_Y", s.state.fills.map(f => [f.id, f.t, f.bin ?? "",
      f.kind, fmt(f.q, 3), fmt(f.price, 9), fmt(f.feeX, 5), fmt(f.feeY)]));
    add(n, "h3", "风险与数据质量");
    json(n, { risk: s.risk, liquidation: s.liquidation, maxInventoryX: s.maxInventoryX,
      minObservedSol: s.minObservedSol, markout: r.markout, riskBreaches: s.riskBreaches,
      quality: s.state.quality, calibrated: s.calibrated, protocolExact: s.protocolExact });
  }
  function compare() {
    const out = E.compare(req(), dataset, cfg()), n = clear("labResult");
    tab("lab");
    tbl(n, "策略 状态 净收益_SOL 手续费_SOL HODL_Alpha 回撤", out.results.map(x => [x.mode, x.status,
      fmt(x.report?.pnl), fmt(x.report?.fee), fmt(x.report?.alpha), fmt(100 * x.maxDrawdown, 2) + "%"]));
    add(n, "p", out.solHold.note, "sectionnote");
    return (last = out.runs.find(r => r.mode === "adaptive"), review(last), out);
  }
  const start = mode => ([sessionReq, sessionEv, session, cursor] = [req(), dataset.slice(),
    E.createSession(req(), cfg(), mode), 0], tab("position"), advance(1));
  function advance(count) {
    if (!session) throw Error("先启动模拟");
    for (let i = 0; i < count && cursor < sessionEv.length; i++) session.push(sessionEv[cursor++]);
    $("progress").textContent = `${cursor}/${sessionEv.length} 已处理事件 · ${source}`;
    const s = session.snapshot();
    return renderSnapshot(s), review(s), s;
  }
  function submit() {
    if (!session) throw Error("先启动模拟");
    const type = val("action"), opts = val("execution"), a = type === "PLAN" ? session.analyze().action : { type };
    if (["OPEN", "ADD", "REPOSITION"].includes(type)) {
      a.spec = { shape: "bid_ask", width: 4, bidFraction: 0.5, askFraction: 0.5, active: 0 };
    } else if (type === "REDUCE") a.fraction = 0.5;
    else if (["FUND", "WITHDRAW"].includes(type)) [a.x, a.y] = [num("flowX"), num("flowY")];
    if (a.type === "NO_LP" || a.type === "HOLD") return void ($("progress").textContent = `模型建议 ${a.type}，未提交动作`);
    session.action(a, opts === "fail" ? { fail: true } : opts === "partial" ? { partial: true }
      : opts === "expire" ? { expiresAfterSeconds: 0 } : {});
    const s = session.snapshot();
    return renderSnapshot(s), review(s);
  }
  const screen = () => (n => (r => (tbl(n, "Pool Regime 准入 风险",
    r.map(x => [x.pool, x.regime, x.admitted ? "是" : "否", x.flags.join(", ")])), r))(
    E.opportunities([{ id: val("pool"), events: observed() }], cfg())))(clear("opportunityResult"));
  for (const b of doc.querySelectorAll("[data-tab]")) b.addEventListener("click", () => tab(b.dataset.tab));
  $("entry").addEventListener("change", () => (
    [$("meme").disabled, $("positionLabel").hidden] = [val("entry") === "sol", val("entry") !== "position"]));
  $("positionLabel").hidden = true;
  $("file").addEventListener("change", guard(async e => {
    const f = e.target.files[0];
    if (f) (v => load(Array.isArray(v) ? v : v.events, "IMPORTED / UNVERIFIED"))(JSON.parse(await f.text()));
  }));
  for (const [id, fn] of [
    ["demo", () => load(E.demo(val("scenario")), "SYNTHETIC DEMO")], ["analyze", plan], ["compare", compare],
    ["labRun", compare], ["screen", screen], ["startAdaptive", () => start("adaptive")],
    ["startManual", () => start("manual")], ["next", () => advance(1)],
    ["remaining", () => advance(sessionEv.length - cursor)], ["submit", submit], ["suite", () => {
      const out = E.scenarioSuite({ ...req(), pool: "DEMO_POOL" }, cfg()), n = clear("labResult");
      tab("lab");
      tbl(n, "情景 Delta_SOL 风险事件 决策",
        out.rows.map(x => [x.id, fmt(x.delta), x.adaptiveRiskBreaches, x.adaptiveActions.join(", ")]));
      json(n, out.summaries);
    }],
    ["save", () => {
      if (!last) throw Error("没有账本");
      const blob = new Blob([JSON.stringify({ source, request: sessionReq, report: last }, null, 2)],
        { type: "application/json" });
      const url = URL.createObjectURL(blob);
      Object.assign(el("a"), { href: url, download: "logearn-simulation.json" }).click();
      URL.revokeObjectURL(url);
    }]
  ]) $(id).addEventListener("click", guard(fn));
  load(E.demo("range"), "SYNTHETIC DEMO");
  return { plan, compare, start, advance, submit, screen, getSnapshot: () => last };
}
if (typeof document !== 'undefined') mountApp(document, Engine);
