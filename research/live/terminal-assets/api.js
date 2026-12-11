const terminalGet = (p, s, ms = 10000) =>
  fetch(s ? p + '?pool=' + encodeURIComponent(s) : p, { cache: 'no-store', signal: AbortSignal.timeout(ms) });
const terminalPost = (p, b, ms) => fetch(p, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(b), signal: AbortSignal.timeout(ms) });
const apiJson = async (req, fb = '请求失败') => ((r) => r.json().then((d) => {
  if (!r.ok) throw Error(reasonText(d.gaps?.[0] ?? d.reason ?? fb));
  return d;
}))(await req());
const runScopedPost = ({ btn, status: st, url, body, ms = 45000, guard, onOk }) => (btn && ($(btn).disabled = true),
  apiJson(() => terminalPost(url, body, ms)).then((d) => (!guard || guard()) && onOk(d),
    (e) => (!guard || guard()) && st && put(st, e.message)).finally(() => btn && ($(btn).disabled = false)));
