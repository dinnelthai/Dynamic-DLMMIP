from __future__ import annotations; import argparse; from datetime import datetime, timezone; import json; import math; import os; from pathlib import Path
import shlex; import signal; import subprocess; import sys; import time; import config
from config import primary_metric_name as metric_name, primary_metric_value as metric_value; ROOT = Path(__file__).parent
STRATEGY_FILE = ROOT / 'strategy.py'; PROGRAM_FILE = ROOT / 'program.md'; LOOP_HISTORY_FILE = config.EXPERIMENTS_DIR / 'loop_history.jsonl'
LOOP_PROMPT_DIR = config.EXPERIMENTS_DIR / 'loop_prompts'
def parse_args(argv: list[str] | None=None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description='Run autonomous DLMM strategy iterations.'); ap.add_argument('--pool', default=config.DEFAULT_POOL)
    ap.add_argument('--horizon', default=config.HORIZON_MODE); ap.add_argument('--rounds', type=int, default=10)
    ap.add_argument('--agent-cmd', default=os.environ.get('AUTORESEARCH_AGENT_CMD', '')); ap.add_argument('--min-improvement', type=float, default=0.0)
    ap.add_argument('--sleep-seconds', type=float, default=0.0); ap.add_argument('--prepare-if-missing', action='store_true')
    ap.add_argument('--days', type=int, default=None); ap.add_argument('--timeframe', default=None); ap.add_argument('--top-wallets', type=int, default=5)
    ap.add_argument('--skip-lp', action='store_true'); ap.add_argument('--eval-mode', default=config.DEFAULT_EVAL_MODE, choices=['split', 'rolling'])
    ap.add_argument('--window-hours', type=float, default=None); ap.add_argument('--start-every-hours', type=float, default=None)
    ap.add_argument('--objective', default=config.DEFAULT_EVAL_OBJECTIVE, choices=['balanced', 'median', 'mean', 'worst']); return ap.parse_args(argv)
def run_command(command, label: str, shell: bool=False) -> subprocess.CompletedProcess:
    completed = subprocess.run(command, cwd=ROOT, shell=shell, text=True, capture_output=True)
    if completed.stdout:
        print(completed.stdout.rstrip())
    if completed.returncode != 0:
        if completed.stderr:
            print(completed.stderr.rstrip(), file=sys.stderr)
        raise RuntimeError(f'{label} failed with exit code {completed.returncode}')
    return completed
def ensure_cached_data(args: argparse.Namespace) -> None:
    if (config.DATA_DIR / args.pool[:12]).exists():
        return
    if not args.prepare_if_missing:
        raise FileNotFoundError(f'No cached data for {args.pool}. Run prepare.py first or pass --prepare-if-missing.')
    hz = config.resolve_horizon_settings(args.horizon, timeframe=args.timeframe, days=args.days)
    cmd = [sys.executable, 'prepare.py', '--pool', args.pool, '--horizon', hz['mode'], '--days', str(hz['days']), '--timeframe', hz['timeframe'], '--top-wallets', str(args.top_wallets), *(['--skip-lp'] if args.skip_lp else [])]
    run_command(cmd, 'prepare.py bootstrap')
def terminate_process_group(process: subprocess.Popen, label: str) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM); process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL); process.wait(timeout=5)
def run_agent_round(command: str, label: str, watched_file: Path, settle_seconds: float=12.0, timeout_seconds: float=900.0) -> dict:
    pre_src = last_src = watched_file.read_text(encoding='utf-8'); stable_since, started = (None, time.monotonic())
    proc = subprocess.Popen(command, cwd=ROOT, shell=True, text=True, start_new_session=True)
    while True:
        rc = proc.poll(); cur_src = watched_file.read_text(encoding='utf-8'); changed = cur_src != pre_src
        if changed:
            if cur_src != last_src or stable_since is None:
                stable_since, last_src = (time.monotonic(), cur_src)
        else:
            last_src, stable_since = (cur_src, None)
        if rc is not None:
            if rc != 0 and (not changed):
                raise RuntimeError(f'{label} failed with exit code {rc}')
            return {'changed': changed, 'forced_exit': False, 'exit_code': rc}
        if changed and stable_since is not None and (time.monotonic() - stable_since >= settle_seconds):
            terminate_process_group(proc, label); return {'changed': True, 'forced_exit': True, 'exit_code': 0}
        if time.monotonic() - started >= timeout_seconds:
            terminate_process_group(proc, label)
            if changed:
                return {'changed': True, 'forced_exit': True, 'exit_code': 0}
            raise RuntimeError(f'{label} timed out after {timeout_seconds:.0f}s without editing strategy.py')
        time.sleep(1.0)
def latest_val_result(before: set[str] | None=None) -> Path:
    cands = sorted(config.EXPERIMENTS_DIR.glob('*_val.json'))
    if before is not None:
        fresh = [p for p in cands if p.name not in before]
        if len(fresh) != 1:
            raise RuntimeError('Expected exactly one fresh validation result')
        return fresh[0]
    if not cands:
        raise FileNotFoundError('No validation result files found in experiments/')
    return cands[-1]
def run_backtest(args: argparse.Namespace, horizon_mode: str) -> tuple[dict, Path]:
    config.EXPERIMENTS_DIR.mkdir(exist_ok=True); before = {p.name for p in config.EXPERIMENTS_DIR.glob('*_val.json')}
    hz = config.resolve_horizon_settings(horizon_mode); wh = args.window_hours if args.window_hours is not None else hz['eval_window_hours']
    sh = args.start_every_hours if args.start_every_hours is not None else hz['eval_step_hours']
    run_command([sys.executable, 'backtest.py', '--split', 'both', '--pool', args.pool, '--horizon', horizon_mode, '--eval-mode', args.eval_mode, '--window-hours', str(wh), '--start-every-hours', str(sh), '--objective', args.objective], 'backtest.py')
    val_file = latest_val_result(before); pl = json.loads(val_file.read_text(encoding='utf-8'))
    if pl.get('pool_address') != args.pool or pl.get('label') != 'val' or pl.get('strategy_source') != STRATEGY_FILE.read_text(encoding='utf-8'):
        raise RuntimeError('Validation result identity mismatch')
    if not math.isfinite(metric_value(pl['metrics'])):
        raise RuntimeError('Non-finite validation metric')
    return (pl['metrics'], val_file)
def build_prompt(args: argparse.Namespace, round_num: int, best_val: float, last_val: float) -> str:
    lr = config.EXPERIMENTS_DIR / 'learning_report.md'; rep_txt = lr.read_text(encoding='utf-8') if lr.exists() else 'No learning report yet.'
    return f"# Autoresearch DLMM Loop Prompt\n\nRound: {round_num}\nPool: {args.pool}\nHorizon mode: {args.horizon}\nEvaluation mode: {args.eval_mode}\nCurrent best validation score: {best_val:+.4f}%\nLast attempted validation score: {last_val:+.4f}%\n\nYou are operating inside {ROOT}. Modify only strategy.py with one targeted change.\n\n## program.md\n\n{PROGRAM_FILE.read_text(encoding='utf-8')}\n\n## learning_report.md\n\n{rep_txt}\n"
def render_agent_command(template: str, prompt: str, prompt_file: Path, args, round_num: int, best_val: float, last_val: float) -> str:
    return template.format(prompt=shlex.quote(prompt), prompt_file=shlex.quote(str(prompt_file)), pool=shlex.quote(args.pool), round=round_num, best_val=f'{best_val:.4f}' if math.isfinite(best_val) else 'nan', last_val=f'{last_val:.4f}' if math.isfinite(last_val) else 'nan', strategy_file=shlex.quote(str(STRATEGY_FILE)), repo_dir=shlex.quote(str(ROOT)))
def append_loop_record(record: dict) -> None:
    config.EXPERIMENTS_DIR.mkdir(exist_ok=True)
    with LOOP_HISTORY_FILE.open('a', encoding='utf-8') as f:
        f.write(json.dumps(record, default=str) + '\n')
def main() -> None:
    args = parse_args()
    if not args.agent_cmd:
        raise SystemExit('Missing --agent-cmd or AUTORESEARCH_AGENT_CMD.')
    config.EXPERIMENTS_DIR.mkdir(exist_ok=True); LOOP_PROMPT_DIR.mkdir(exist_ok=True); ensure_cached_data(args)
    hm = config.normalize_horizon_mode(args.horizon); best_source = STRATEGY_FILE.read_text(encoding='utf-8'); base_m, _ = run_backtest(args, hm)
    best_val = last_val = metric_value(base_m); base_name = metric_name(base_m)
    for r_num in range(1, args.rounds + 1):
        append_loop_record({'recorded_at': datetime.now(timezone.utc).isoformat(), 'round': r_num, 'pool_address': args.pool, 'status': 'started', 'best_val_net_pnl_pct': best_val, 'last_val_net_pnl_pct': last_val})
        prompt = build_prompt(args, r_num, best_val, last_val); p_file = LOOP_PROMPT_DIR / f'round_{r_num:03d}.md'
        p_file.write_text(prompt, encoding='utf-8'); pre_src = STRATEGY_FILE.read_text(encoding='utf-8')
        try:
            ag_res = run_agent_round(render_agent_command(args.agent_cmd, prompt, p_file, args, r_num, best_val, last_val), f'agent round {r_num}', STRATEGY_FILE)
        except Exception as exc:
            append_loop_record({'recorded_at': datetime.now(timezone.utc).isoformat(), 'round': r_num, 'pool_address': args.pool, 'status': 'agent_error', 'error': str(exc)})
            raise
        post_src = STRATEGY_FILE.read_text(encoding='utf-8')
        if post_src == pre_src:
            append_loop_record({'recorded_at': datetime.now(timezone.utc).isoformat(), 'round': r_num, 'pool_address': args.pool, 'status': 'no_change', 'best_val_net_pnl_pct': best_val, 'agent_forced_exit': ag_res['forced_exit']})
        else:
            try:
                m, vf = run_backtest(args, hm)
                if metric_name(m) != base_name:
                    raise RuntimeError('Validation objective changed during optimization')
            except Exception:
                STRATEGY_FILE.write_text(best_source, encoding='utf-8')
                raise
            last_val = metric_value(m)
            if last_val > best_val + args.min_improvement:
                best_val, best_source, status = (last_val, post_src, 'kept')
            else:
                STRATEGY_FILE.write_text(best_source, encoding='utf-8'); status = 'reverted'
            append_loop_record({'recorded_at': datetime.now(timezone.utc).isoformat(), 'round': r_num, 'pool_address': args.pool, 'status': status, 'trial_val_net_pnl_pct': last_val, 'best_val_net_pnl_pct': best_val, 'agent_forced_exit': ag_res['forced_exit'], 'result_file': str(vf), 'prompt_file': str(p_file)})
        if args.sleep_seconds > 0 and r_num < args.rounds:
            time.sleep(args.sleep_seconds)
if __name__ == '__main__':
    main()
