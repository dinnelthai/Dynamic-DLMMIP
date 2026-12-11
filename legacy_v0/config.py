from __future__ import annotations
import argparse, json, os, subprocess, threading, time, urllib.parse, urllib.request
from pathlib import Path

for q in (Path(__file__).resolve().parents[1] / '.env', Path(__file__).parent / '.env'):
    if q.exists():
        for ln in q.read_text('utf-8').splitlines():
            k, s, v = ln.strip().partition('=')
            if s and not k.startswith('#') and k.strip() and (w := v.strip().strip('"\'')):
                os.environ.setdefault(k.strip(), w)
        break
DATA_DIR, EXPERIMENTS_DIR, EG = Path('data'), Path('experiments'), os.environ.get
METEORA_API, METEORA_RATE_DELAY, LPAGENT_API, LPAGENT_RPM_PER_KEY = 'https://dlmm.datapi.meteora.ag', 0.04, 'https://api.lpagent.io/open-api/v1', 5
DEFAULT_POOL, BACKTEST_DAYS, BACKTEST_TIMEFRAME = EG('DEFAULT_POOL', 'BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh'), int(EG('BACKTEST_DAYS', '30')), EG('BACKTEST_TIMEFRAME', '1h')
INITIAL_CAPITAL, HORIZON_MODE = float(EG('INITIAL_CAPITAL', '1000')), EG('HORIZON_MODE', 'swing')
DEFAULT_EVAL_MODE, DEFAULT_EVAL_OBJECTIVE, HORIZON_ALIASES = EG('EVAL_MODE', 'rolling'), EG('EVAL_OBJECTIVE', 'balanced'), {'7d_hold': '7d_profile'}
_SK = ('NUM_BINS', 'SHAPE', 'REBALANCE_THRESHOLD', 'MIN_CANDLES_BETWEEN_REBALANCE', 'MA_WINDOW', 'VOLATILITY_WINDOW')
_HS = ('timeframe', 'days', 'hold_min_hours', 'hold_max_hours', 'eval_window_hours', 'eval_step_hours')
HORIZON_PRESETS = {k: {**dict(zip(_HS, a[:6])), 'strategy': dict(zip(_SK, a[6:]))} for k, a in {
    'scalp': ('5m', 7, 0.0, 6.0, 3.0, 0.5, 45, 'curve', 0.5, 6, 12, 12),
    'intraday': ('30m', 14, 6.0, 36.0, 18.0, 2.0, 57, 'spot', 0.6, 4, 16, 16),
    'swing': ('1h', 30, 36.0, 168.0, 72.0, 6.0, 81, 'spot', 0.75, 12, 24, 24),
    '7d_profile': ('1h', 45, 72.0, 240.0, 168.0, 12.0, 101, 'spot', 0.82, 24, 48, 36)}.items()}
def normalize_horizon_mode(mode=None):
    if (m := HORIZON_ALIASES.get(r := (mode or HORIZON_MODE or 'swing').strip().lower(), r)) not in HORIZON_PRESETS:
        raise ValueError(f'Unknown horizon mode: {m}')
    return m
horizon_settings = lambda mode=None: HORIZON_PRESETS[normalize_horizon_mode(mode)].copy()
resolve_horizon_settings = lambda mode=None, tf=None, days=None: {**(p := HORIZON_PRESETS[rm := normalize_horizon_mode(mode)]), 'mode': rm, 'timeframe': tf or p['timeframe'], 'days': int(days if days is not None else p['days']), 'eval_window_hours': float(p['eval_window_hours']), 'eval_step_hours': float(p['eval_step_hours']), 'strategy': dict(p['strategy'])}
benchmark_filter_range = lambda m=None: ((s := resolve_horizon_settings(m))['hold_min_hours'], s['hold_max_hours'])
class KeyManager:
    def __init__(self, raw_keys: str | None = None) -> None:
        self.keys = [k.strip() for k in (EG('LPAGENT_API_KEYS', '') if raw_keys is None else raw_keys).split(',') if k.strip()]
        self._call_log, self._lock = {k: [] for k in self.keys}, threading.Lock()
    available, total_rpm = property(lambda s: bool(s.keys)), property(lambda s: len(s.keys) * LPAGENT_RPM_PER_KEY)
    def get_key(self) -> str:
        if not self.keys:
            raise RuntimeError('No LP Agent API keys configured.')
        while True:
            with self._lock:
                now, best, blast, mwait = time.time(), None, float('inf'), float('inf')
                for k in self.keys:
                    log = self._call_log[k] = [t for t in self._call_log[k] if now - t < 60.0]
                    if len(log) < LPAGENT_RPM_PER_KEY and (lt := log[-1] if log else 0.0) < blast:
                        best, blast = k, lt
                    elif len(log) >= LPAGENT_RPM_PER_KEY and log:
                        mwait = min(mwait, 60.0 - (now - log[0]))
                if best is not None:
                    self._call_log[best].append(now)
                    return best
            time.sleep(max(0.1, mwait if mwait < float('inf') else 0.1) + 0.05)
keys = KeyManager()
primary_metric_name = lambda metrics=None: (metrics or {}).get('primary_metric_name', 'net_pnl_pct')
primary_metric_value = lambda m: float(m.get('primary_metric_value', m.get('net_pnl_pct', float('-inf'))))
write_json = lambda p, o: p.write_text(json.dumps(o, indent=2, default=str), encoding='utf-8')
read_json = lambda p, d=None: json.loads(p.read_text('utf-8')) if p.exists() else ({} if d is None else d)
http_json = lambda u, p=None, h=None, d=0.0: (time.sleep(d) if d else None, json.loads(urllib.request.urlopen(urllib.request.Request(u + (('?' + urllib.parse.urlencode(p)) if p else ''), headers=h or {}), timeout=30).read()))[1]
def append_jsonl(p: Path, o: dict) -> Path:
    EXPERIMENTS_DIR.mkdir(exist_ok=True)
    with p.open('a', encoding='utf-8') as f:
        f.write(json.dumps(o, default=str) + '\n')
    return p
def run_cmd(cmd, cwd, label):
    if (c := subprocess.run(cmd, cwd=cwd, text=True, capture_output=True)).returncode != 0:
        raise RuntimeError(f'{label} failed ({c.returncode}): {c.stderr.strip()}')
    return c
def cli_parse(desc: str, extra: tuple = (), argv=None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=desc)
    for f, kw in (('--pool', {'default': DEFAULT_POOL}), ('--horizon', {'default': HORIZON_MODE}), ('--eval-mode', {'default': DEFAULT_EVAL_MODE, 'choices': ['split', 'rolling']}), ('--window-hours', {'type': float}), ('--start-every-hours', {'type': float}), ('--objective', {'default': DEFAULT_EVAL_OBJECTIVE, 'choices': ['balanced', 'median', 'mean', 'worst']})) + extra:
        ap.add_argument(f, **(kw if isinstance(kw, dict) else ({'action': 'store_true'} if kw == 'flag' else {'type': kw[0], 'default': kw[1]})))
    return ap.parse_args(argv)
