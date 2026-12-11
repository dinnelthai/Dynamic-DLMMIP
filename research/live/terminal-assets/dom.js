const $ = (i) => document.getElementById(i), fmt = (n) => (Number.isFinite(n) ? n.toPrecision(6) : '—');
const put = (i, x) => ($(i).textContent = x ?? '—'), puts = (ps) => ps.forEach(([i, v]) => put(i, v));
const clearEls = (ids) => ids.forEach((i) => $(i).replaceChildren());
const short = (a) => (typeof a === 'string' && a.length > 14 ? a.slice(0, 7) + '…' + a.slice(-5) : a ?? '—');
const on = (i, ev, fn) => $(i).addEventListener(ev, fn), onClicks = (ps) => ps.forEach(([i, f]) => on(i, 'click', f));
const onAll = (s, ev, fn) => document.querySelectorAll(s).forEach((x) => x.addEventListener(ev, () => fn(x)));
const mkEl = (t, p = {}, ...k) => ((e) => (k.length && e.append(...k), e))(Object.assign(document.createElement(t), p));
const num = (i) => ((v) => (check(v && Number.isFinite(Number(v)), '检查 ' + i), Number(v)))($(i).value.trim());
const rowOf = (cs) => mkEl('tr', {}, ...cs.map((v) => mkEl('td', { textContent: v })));
const btnCell = (tr, t, d, fn) => ((b) => (b.addEventListener('click', fn), tr.append(mkEl('td', {}, b)), b))(
  mkEl('button', { type: 'button', textContent: t, disabled: d, onclick: fn }));
const fillDl = (i, fs) => $(i).replaceChildren(...Object.entries(fs)
  .flatMap(([k, v]) => [mkEl('dt', { textContent: k }), mkEl('dd', { textContent: String(v) })]));
const fillTable = (i, rs, mk, emp = 0) => $(i).replaceChildren(...(!rs?.length && emp > 0 ? [rowOf(['暂无'])]
  : (rs ?? []).map((r) => ((x) => Array.isArray(x) ? rowOf(x) : x)(mk ? mk(r) : r))));
const dlFile = (n, t, type = 'application/json') => ((a) => (a.click(), setTimeout(() => URL.revokeObjectURL(a.href),
  1000)))(mkEl('a', { href: URL.createObjectURL(new Blob([t], { type })), download: n }));
const bindFiles = (sp) => sp.forEach(([i, c, st, m, j, oc]) => (on(i, 'change', () => ((f) => f && f.text()
  .then((t) => (check(f.size <= m, '过大'), j(JSON.parse(t)))).catch((e) => st && put(st, e.message)))($(i).files[0])),
c && on(c, 'click', () => ($(i).value = '', oc()))));
const scopedGet = (u, s, ep, ok, err, ms = 10000) => apiJson(() => terminalGet(u, s, ms))
  .then((r) => sameScope(ep, s, poolEpoch, target) && ok(r), (e) => sameScope(ep, s, poolEpoch, target) && err?.(e));
