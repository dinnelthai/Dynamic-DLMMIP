from __future__ import annotations
import math, os, shlex, signal, subprocess, sys, time, config
from datetime import datetime, timezone

ROOT = config.Path(__file__).parent
STRATEGY_FILE, PROGRAM_FILE = ROOT / 'strategy.py', ROOT / 'program.md'
LOOP_HISTORY_FILE, LOOP_PROMPT_DIR = config.EXPERIMENTS_DIR / 'loop_history.jsonl', config.EXPERIMENTS_DIR / 'loop_prompts'
parse_args = lambda argv=None: config.cli_parse('Run autonomous DLMM strategy iterations.', (('--rounds', (int, 10)), ('--agent-cmd', (str, os.environ.get('AUTORESEARCH_AGENT_CMD', ''))), ('--min-improvement', (float, 0.0)), ('--sleep-seconds', (float, 0.0)), ('--prepare-if-missing', 'flag'), ('--days', (int, None)), ('--timeframe', (str, None)), ('--top-wallets', (int, 5)), ('--skip-lp', 'flag')), argv)
run_command = lambda cmd, label, shell=False: config.run_cmd(cmd, ROOT, label)
def ensure_cached_data(args) -> None:
    if (config.DATA_DIR / args.pool[:12]).exists():
        return
    if not args.prepare_if_missing:
        raise FileNotFoundError(f'No cached data for {args.pool}.')
    hz = config.resolve_horizon_settings(args.horizon, args.timeframe, args.days)
    run_command([sys.executable, 'prepare.py', '--pool', args.pool, '--horizon', hz['mode'], '--days', str(hz['days']), '--timeframe', hz['timeframe'], '--top-wallets', str(args.top_wallets)] + (['--skip-lp'] if args.skip_lp else []), 'prepare.py')
def run_agent_round(cmd: str, label: str, watched: config.Path, settle: float = 12.0, timeout: float = 900.0) -> dict:
    pre, stable, started = watched.read_text('utf-8'), None, time.monotonic()
    last, proc = pre, subprocess.Popen(cmd, cwd=ROOT, shell=True, text=True, start_new_session=True)
    while True:
        rc, cur = proc.poll(), watched.read_text('utf-8')
        ch = cur != pre
        stable, last = ((time.monotonic(), cur) if cur != last or stable is None else (stable, cur)) if ch else (None, cur)
        if rc is not None:
            if rc != 0 and not ch:
                raise RuntimeError(f'{label} failed ({rc})')
            return {'changed': ch, 'forced_exit': False, 'exit_code': rc}
        if (ch and stable is not None and time.monotonic() - stable >= settle) or time.monotonic() - started >= timeout:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                if proc.poll() is not None:
                    break
                try:
                    os.killpg(proc.pid, sig)
                    proc.wait(timeout=5)
                except (OSError, subprocess.TimeoutExpired):
                    pass
            if ch:
                return {'changed': True, 'forced_exit': True, 'exit_code': 0}
            raise RuntimeError(f'{label} timed out')
        time.sleep(1.0)
def run_backtest(args, hm: str) -> tuple[dict, config.Path]:
    config.EXPERIMENTS_DIR.mkdir(exist_ok=True)
    before, hz = {p.name for p in config.EXPERIMENTS_DIR.glob('*_val.json')}, config.resolve_horizon_settings(hm)
    run_command([sys.executable, 'backtest.py', '--split', 'both', '--pool', args.pool, '--horizon', hm, '--eval-mode', args.eval_mode, '--window-hours', str(args.window_hours or hz['eval_window_hours']), '--start-every-hours', str(args.start_every_hours or hz['eval_step_hours']), '--objective', args.objective], 'backtest.py')
    fresh = [p for p in sorted(config.EXPERIMENTS_DIR.glob('*_val.json')) if p.name not in before]
    if len(fresh) != 1 or (pl := config.json.loads(fresh[0].read_text('utf-8'))).get('pool_address') != args.pool or pl.get('label') != 'val' or pl.get('strategy_source') != STRATEGY_FILE.read_text('utf-8') or not math.isfinite(config.primary_metric_value(pl['metrics'])):
        raise RuntimeError('Validation mismatch')
    return pl['metrics'], fresh[0]
def main() -> None:
    if not (args := parse_args()).agent_cmd:
        raise SystemExit('Missing --agent-cmd or AUTORESEARCH_AGENT_CMD.')
    config.EXPERIMENTS_DIR.mkdir(exist_ok=True)
    LOOP_PROMPT_DIR.mkdir(exist_ok=True)
    ensure_cached_data(args)
    hm, bs = config.normalize_horizon_mode(args.horizon), STRATEGY_FILE.read_text('utf-8')
    bv = lv = config.primary_metric_value(bm := run_backtest(args, hm)[0])
    bn = config.primary_metric_name(bm)
    log = lambda rn, st, **kw: config.append_jsonl(LOOP_HISTORY_FILE, {'recorded_at': datetime.now(timezone.utc).isoformat(), 'round': rn, 'pool_address': args.pool, 'status': st, **kw})
    for r in range(1, args.rounds + 1):
        log(r, 'started', best_val_net_pnl_pct=bv, last_val_net_pnl_pct=lv)
        lr = config.EXPERIMENTS_DIR / 'learning_report.md'
        pr = f"# Round {r}\nPool: {args.pool} | Best: {bv:+.4f}% | Last: {lv:+.4f}%\n{PROGRAM_FILE.read_text('utf-8')}\n{lr.read_text('utf-8') if lr.exists() else ''}\n"
        (pf := LOOP_PROMPT_DIR / f'round_{r:03d}.md').write_text(pr, encoding='utf-8')
        pre = STRATEGY_FILE.read_text('utf-8')
        ag = run_agent_round(args.agent_cmd.format(prompt=shlex.quote(pr), prompt_file=shlex.quote(str(pf)), pool=shlex.quote(args.pool), round=r, best_val=f'{bv:.4f}', last_val=f'{lv:.4f}', strategy_file=shlex.quote(str(STRATEGY_FILE)), repo_dir=shlex.quote(str(ROOT))), f'round {r}', STRATEGY_FILE)
        if (post := STRATEGY_FILE.read_text('utf-8')) == pre:
            log(r, 'no_change', best_val_net_pnl_pct=bv, agent_forced_exit=ag['forced_exit'])
        else:
            try:
                m, vf = run_backtest(args, hm)
                if config.primary_metric_name(m) != bn:
                    raise RuntimeError('Validation objective changed')
            except Exception:
                STRATEGY_FILE.write_text(bs, encoding='utf-8')
                raise
            lv = config.primary_metric_value(m)
            if lv > bv + args.min_improvement:
                bv, bs, st = lv, post, 'kept'
            else:
                STRATEGY_FILE.write_text(bs, encoding='utf-8')
                st = 'reverted'
            log(r, st, trial_val_net_pnl_pct=lv, best_val_net_pnl_pct=bv, agent_forced_exit=ag['forced_exit'], result_file=str(vf), prompt_file=str(pf))
        if args.sleep_seconds > 0 and r < args.rounds:
            time.sleep(args.sleep_seconds)
if __name__ == '__main__':
    main()
