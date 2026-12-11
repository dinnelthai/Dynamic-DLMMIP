#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
python3 - "${LIVE_PORT:-8788}" "${EXTRA_LIVE_PORT:-8789}" "${WEB_PORT:-8790}" << 'PYEOF'
import json, os, subprocess, sys, time, urllib.request as ur
from pathlib import Path
lp, ep, wp = [int(x) for x in sys.argv[1:4]]
root, data, rd, now = Path.cwd(), Path.cwd() / "data", Path.cwd() / "data" / "raw", time.time()
def get(port, path):
  try:
    with ur.urlopen(ur.Request(f"http://127.0.0.1:{port}{path}", headers={"Host": f"127.0.0.1:{port}"}),
                    timeout=2.5) as r: return r.status, json.loads(r.read())
  except Exception as e: return None, str(e)
print(f"=== Status ({time.strftime('%Y-%m-%d %H:%M:%S %Z')}) ===\n[1] Services & Locks")
for lbl, port in [("Collector1", lp), ("Collector2(opt)", ep), ("Terminal", wp)]:
  c, p = get(port, "/health")
  tag = "UP  " if (ok := c == 200 and isinstance(p, dict)) else ("IDLE" if "opt" in lbl else "DOWN")
  print(f"  {tag} 127.0.0.1:{port:<5d} {lbl:<16s} {p.get('pool', p) if ok else p}")
for lk in sorted(data.glob("*/*/writer.lock")):
  pt = lk.read_text("utf-8", "ignore").strip()
  try: up = pt.isdigit() and (os.kill(int(pt), 0) or True)
  except OSError: up = False
  print(f"  LOCK {lk.relative_to(root)} PID={pt or '?'} [{'ALIVE' if up else 'STALE'}]")
pp = get(wp, "/api/terminal/paper-pools")[1]
for p in (pp.get("pools") if isinstance(pp, dict) else None) or [
  x.name for x in sorted((data / "live").glob("*")) if (x / "state.json").is_file()]:
  sf, dg = data / "live" / p / "state.json", get(wp, f"/api/terminal/diagnostics?pool={p}")[1]
  print(f"\n  Pool: {p}")
  for sn, s in sorted((json.loads(sf.read_text("utf-8")).get("streams") or {}).items()) if sf.is_file() else []:
    rec, sl = s.get("receivedAt"), (s.get("evidence") or {}).get("slot", "-")
    print(f"    {sn:<22s} {s.get('status', '?'):<18s} "
          f"age={f'{now - rec / 1000:.0f}s' if isinstance(rec, int) else 'n/a':<6s} slot={sl}")
  pd = dg.get("paper") if isinstance(dg, dict) else None
  if isinstance(pd, dict) and pd.get("active") and (exp := pd.get("experiment")):
    dy = exp.get("decimalsY") or 9
    print(f"    paper {exp.get('id')} run={pd['active'].get('running')} snaps={exp.get('snapshotCount')}")
    for r in exp.get("rows") or []:
      raw = str((r.get("latest") or {}).get("navYRaw", "0"))
      val = int(raw) / 10 ** dy if raw.lstrip("-").isdigit() else 0.0
      print(f"      {r.get('mode', '?'):<9s} {r.get('status', '?'):<12s} NAV={val:,.4f} {'USDC' if dy == 6 else 'SOL'}")
du = subprocess.run(["du", "-sh", str(rd)], capture_output=True, text=True, timeout=10) if rd.is_dir() else None
if du: print(f"\n[3] Disk: {du.stdout.split()[0] if du.returncode == 0 and du.stdout.strip() else '?'}")
PYEOF
