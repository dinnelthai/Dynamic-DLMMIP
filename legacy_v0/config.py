from __future__ import annotations
import os
from pathlib import Path
import threading
import time

def _load_env() -> None:
    root_env = Path(__file__).resolve().parents[1] / '.env'
    env_path = root_env if root_env.exists() else Path(__file__).parent / '.env'
    if not env_path.exists():
        return
    for raw in env_path.read_text(encoding='utf-8').splitlines():
        line = raw.strip()
        if line and (not line.startswith('#')) and ('=' in line):
            k, _, v = line.partition('=')
            k, v = (k.strip(), v.strip().strip('"').strip("'"))
            if k and v:
                os.environ.setdefault(k, v)
_load_env()
DATA_DIR = Path('data')
EXPERIMENTS_DIR = Path('experiments')
METEORA_API = 'https://dlmm.datapi.meteora.ag'
METEORA_RATE_DELAY = 0.04
LPAGENT_API = 'https://api.lpagent.io/open-api/v1'
LPAGENT_RPM_PER_KEY = 5
DEFAULT_POOL = os.environ.get('DEFAULT_POOL', 'BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh')
BACKTEST_DAYS = int(os.environ.get('BACKTEST_DAYS', '30'))
BACKTEST_TIMEFRAME = os.environ.get('BACKTEST_TIMEFRAME', '1h')
INITIAL_CAPITAL = float(os.environ.get('INITIAL_CAPITAL', '1000'))
HORIZON_MODE = os.environ.get('HORIZON_MODE', 'swing')
DEFAULT_EVAL_MODE = os.environ.get('EVAL_MODE', 'rolling')
DEFAULT_EVAL_OBJECTIVE = os.environ.get('EVAL_OBJECTIVE', 'balanced')
HORIZON_PRESETS: dict[str, dict] = {'scalp': {'timeframe': '5m', 'days': 7, 'hold_min_hours': 0.0, 'hold_max_hours': 6.0, 'eval_window_hours': 3.0, 'eval_step_hours': 0.5, 'strategy': {'NUM_BINS': 45, 'SHAPE': 'curve', 'REBALANCE_THRESHOLD': 0.5, 'MIN_CANDLES_BETWEEN_REBALANCE': 6, 'MA_WINDOW': 12, 'VOLATILITY_WINDOW': 12}}, 'intraday': {'timeframe': '30m', 'days': 14, 'hold_min_hours': 6.0, 'hold_max_hours': 36.0, 'eval_window_hours': 18.0, 'eval_step_hours': 2.0, 'strategy': {'NUM_BINS': 57, 'SHAPE': 'spot', 'REBALANCE_THRESHOLD': 0.6, 'MIN_CANDLES_BETWEEN_REBALANCE': 4, 'MA_WINDOW': 16, 'VOLATILITY_WINDOW': 16}}, 'swing': {'timeframe': '1h', 'days': 30, 'hold_min_hours': 36.0, 'hold_max_hours': 168.0, 'eval_window_hours': 72.0, 'eval_step_hours': 6.0, 'strategy': {'NUM_BINS': 81, 'SHAPE': 'spot', 'REBALANCE_THRESHOLD': 0.75, 'MIN_CANDLES_BETWEEN_REBALANCE': 12, 'MA_WINDOW': 24, 'VOLATILITY_WINDOW': 24}}, '7d_profile': {'timeframe': '1h', 'days': 45, 'hold_min_hours': 72.0, 'hold_max_hours': 240.0, 'eval_window_hours': 168.0, 'eval_step_hours': 12.0, 'strategy': {'NUM_BINS': 101, 'SHAPE': 'spot', 'REBALANCE_THRESHOLD': 0.82, 'MIN_CANDLES_BETWEEN_REBALANCE': 24, 'MA_WINDOW': 48, 'VOLATILITY_WINDOW': 36}}}
HORIZON_ALIASES = {'7d_hold': '7d_profile'}

def normalize_horizon_mode(mode: str | None) -> str:
    m = HORIZON_ALIASES.get((mode or HORIZON_MODE or 'swing').strip().lower(), (mode or HORIZON_MODE or 'swing').strip().lower())
    if m not in HORIZON_PRESETS:
        raise ValueError(f"Unknown horizon mode: {m}. Supported modes: {', '.join(sorted(HORIZON_PRESETS))}")
    return m

def horizon_settings(mode: str | None=None) -> dict:
    return HORIZON_PRESETS[normalize_horizon_mode(mode)].copy()

def resolve_horizon_settings(mode: str | None=None, timeframe: str | None=None, days: int | None=None) -> dict:
    rm = normalize_horizon_mode(mode)
    p = HORIZON_PRESETS[rm]
    return {'mode': rm, 'timeframe': timeframe or p['timeframe'], 'days': int(days if days is not None else p['days']), 'hold_min_hours': p['hold_min_hours'], 'hold_max_hours': p['hold_max_hours'], 'eval_window_hours': float(p['eval_window_hours']), 'eval_step_hours': float(p['eval_step_hours']), 'strategy': dict(p['strategy'])}

def benchmark_filter_range(mode: str | None=None) -> tuple[float, float]:
    s = resolve_horizon_settings(mode)
    return (s['hold_min_hours'], s['hold_max_hours'])

class KeyManager:

    def __init__(self, raw_keys: str | None=None) -> None:
        raw = os.environ.get('LPAGENT_API_KEYS', '') if raw_keys is None else raw_keys
        self.keys = [k.strip() for k in raw.split(',') if k.strip()]
        self._call_log: dict[str, list[float]] = {k: [] for k in self.keys}
        self._lock = threading.Lock()

    @property
    def available(self) -> bool:
        return len(self.keys) > 0

    @property
    def total_rpm(self) -> int:
        return len(self.keys) * LPAGENT_RPM_PER_KEY

    def get_key(self) -> str:
        if not self.keys:
            raise RuntimeError('No LP Agent API keys configured. Add LPAGENT_API_KEYS=key1,key2 to .env')
        while True:
            with self._lock:
                now = time.time()
                best_key, best_last, min_wait = (None, float('inf'), float('inf'))
                for key in self.keys:
                    log = self._call_log[key]
                    log[:] = [t for t in log if now - t < 60.0]
                    if len(log) < LPAGENT_RPM_PER_KEY:
                        last_t = log[-1] if log else 0.0
                        if last_t < best_last:
                            best_key, best_last = (key, last_t)
                    elif log:
                        min_wait = min(min_wait, 60.0 - (now - log[0]))
                if best_key is not None:
                    self._call_log[best_key].append(now)
                    return best_key
                wait_time = max(0.1, min_wait if min_wait < float('inf') else 0.1)
            time.sleep(wait_time + 0.05)

    def status(self) -> str:
        if not self.keys:
            return 'No API keys configured'
        with self._lock:
            now = time.time()
            lines = [f'Keys: {len(self.keys)} | Max throughput: {self.total_rpm} RPM']
            for i, key in enumerate(self.keys, 1):
                cnt = sum((1 for t in self._call_log[key] if now - t < 60.0))
                lines.append(f'  [{i}] {key[:12]}...{key[-4:]} — {cnt}/{LPAGENT_RPM_PER_KEY} calls in last 60s')
            return '\n'.join(lines)
keys = KeyManager()

def primary_metric_name(metrics: dict=None) -> str:
    return (metrics or {}).get('primary_metric_name', 'net_pnl_pct')

def primary_metric_value(metrics: dict) -> float:
    return float(metrics.get('primary_metric_value', metrics.get('net_pnl_pct', float('-inf'))))
