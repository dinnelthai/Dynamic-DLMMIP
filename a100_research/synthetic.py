from __future__ import annotations

import datetime as dt
import hashlib
import json
from pathlib import Path
from typing import Any
import pyarrow as pa
import pyarrow.parquet as pq

from .schemas import IDL_BLOB, SCHEMAS
from .warehouse import Q64, sha256_file

DEFAULT_POOL = 'HKfE9AfRahft9ZLzGPeigNSGb19FqeauucUuqnAw2Fae'
DEFAULT_MINT_X = 'CUg7AzWL5p8imZVqqdjEPgRhUsXAkBMW5JxkSJ9fpump'
DEFAULT_MINT_Y = 'So11111111111111111111111111111111111111112'


def generate_synthetic_study(
    output_dir: Path, days: int = 3, snapshots_per_day: int = 120, profile: str = 'mixed_profitable',
    pool: str = DEFAULT_POOL, mint_x: str = DEFAULT_MINT_X, mint_y: str = DEFAULT_MINT_Y,
    decimals_x: int = 6, decimals_y: int = 9, bin_step: int = 100, anchor_slot: int = 474700000,
    start_utc_day: str = '2026-11-25',
) -> Path:
    study_name = 'study-synthetic-0001'
    study_dir = Path(output_dir).expanduser() / 'datasets' / study_name
    study_dir.mkdir(parents=True, exist_ok=True)
    base_day = dt.date.fromisoformat(start_utc_day)
    start_ms = int(dt.datetime.combine(base_day, dt.time(), dt.timezone.utc).timestamp() * 1000)
    revisions_catalog: list[dict[str, Any]] = []
    active_id, slot, total_steps, global_step = 0, anchor_slot + 10, days * snapshots_per_day, 0
    cum_fg_x: dict[int, int] = {}
    cum_fg_y: dict[int, int] = {}
    unit_x, unit_y, pow_dx_dy = 10 ** decimals_x, 10 ** decimals_y, 10.0 ** (decimals_x - decimals_y)
    fee_mult, base_factor = (0, 0) if profile == 'unprofitable_zero_fee' else (1, 10000)
    static_fee_cfg = {
        'base_factor': str(base_factor), 'filter_period': 30, 'decay_period': 600, 'reduction_factor': 5000,
        'variable_fee_control': '0', 'max_volatility_accumulator': 350000, 'min_bin_id': -10000,
        'max_bin_id': 10000, 'protocol_share': 500, 'base_fee_power_factor': 0, 'function_type': 0,
        'collect_fee_mode': 0}
    arr_pda = ('8cb7AB4rh9prA5pxCC97aeNhzENXVdRHSC49iqiLUnHy', '79NmUb5hGn5eHZ4RbN21zq32RzXpP2sGkBQTBnA1rcuy')
    for d_idx in range(days):
        day_date = base_day + dt.timedelta(days=d_idx)
        day_str = day_date.isoformat()
        day_lo_ms = int(dt.datetime.combine(day_date, dt.time(), dt.timezone.utc).timestamp() * 1000)
        pool_rows, bin_rows, swap_rows, tx_rows, idx_rows = [], [], [], [], []
        for s_idx in range(snapshots_per_day):
            slot += 35
            obs_ms = day_lo_ms + s_idx * 15000 + 500
            bt, phase = obs_ms // 1000, global_step / max(1, total_steps)
            if profile == 'unprofitable_zero_fee':
                active_id -= 1 if s_idx % 4 == 0 else 0
            elif 0.25 <= phase < 0.4:
                active_id += 1 if s_idx % 3 == 0 else 0
            elif 0.55 <= phase < 0.65:
                active_id -= 1 if s_idx % 3 == 0 else 0
            else:
                active_id += 1 if s_idx % 2 == 0 else -1
            fee_state = {
                'static': static_fee_cfg, 'lastUpdatedAtRaw': str(bt), 'poolStatus': 0,
                'variable': {'volatility_accumulator': '0', 'volatility_reference': '0',
                             'index_reference': active_id, 'last_update_timestamp': str(bt)}}
            src_sha = hashlib.sha256(f'snap-{slot}'.encode()).hexdigest()
            dec_sha = hashlib.sha256(f'dec-{slot}'.encode()).hexdigest()
            pool_rows.append({
                'pool': pool, 'day': day_str, 'source_sha256': src_sha, 'idlBlob': IDL_BLOB, 'mintX': mint_x,
                'mintY': mint_y, 'feeStateJson': json.dumps(fee_state, sort_keys=True), 'decoded_sha256': dec_sha,
                'slot': slot, 'observedAtMs': obs_ms, 'decimalsX': decimals_x, 'decimalsY': decimals_y,
                'activeId': active_id, 'binStep': bin_step, 'expectedArrays': 2, 'decodedArrays': 2})
            base_arr = active_id // 70
            for arr_idx, arr_addr in zip((base_arr - 1, base_arr), arr_pda):
                for i in range(70):
                    bid = arr_idx * 70 + i
                    raw_p = max(1, int(round((1.0 + bin_step / 10000.0) ** bid * Q64)))
                    human_p = raw_p / Q64 * pow_dx_dy
                    ax_raw = 0 if bid < active_id else int((25.0 if bid > active_id else 12.5) / human_p * unit_x)
                    ay_raw = 25 * unit_y if bid < active_id else (0 if bid > active_id else int(12.5 * unit_y))
                    if fee_mult > 0 and abs(bid - active_id) <= 6:
                        cum_fg_x[bid] = cum_fg_x.get(bid, 0) + int(0.0025 / human_p * unit_x) * Q64 // 500
                        cum_fg_y[bid] = cum_fg_y.get(bid, 0) + int(0.008 * unit_y) * Q64 // 500
                    else:
                        cum_fg_x.setdefault(bid, 0)
                        cum_fg_y.setdefault(bid, 0)
                    bin_rows.append({
                        'pool': pool, 'day': day_str, 'source_sha256': src_sha, 'idlBlob': IDL_BLOB,
                        'mintX': mint_x, 'mintY': mint_y, 'arrayAddress': arr_addr, 'amountXRaw': str(ax_raw),
                        'amountYRaw': str(ay_raw), 'priceQ64Raw': str(raw_p), 'liquiditySupplyRaw': str(500 * Q64),
                        'feeXPerTokenRaw': str(cum_fg_x[bid]), 'feeYPerTokenRaw': str(cum_fg_y[bid]),
                        'openOrderAmountRaw': None, 'totalProcessingOrderAmountRaw': None,
                        'processedOrderRemainingAmountRaw': None, 'slot': slot, 'observedAtMs': obs_ms,
                        'decimalsX': decimals_x, 'decimalsY': decimals_y, 'activeId': active_id,
                        'binStep': bin_step, 'arrayIndex': arr_idx, 'arrayVersion': 2, 'binId': bid})
            sig, is_buy = f'sig{slot}{s_idx:04d}'.ljust(64, '1'), s_idx % 2 == 0
            tx_sha = hashlib.sha256(sig.encode()).hexdigest()
            human_p = max(1, int(round((1.0 + bin_step / 10000.0) ** active_id * Q64))) / Q64 * pow_dx_dy
            sol_vol_raw, x_vol_raw = 12 * unit_y, int(12.0 / human_p * unit_x)
            mm_fee = int(sol_vol_raw * 0.0095) if fee_mult > 0 else 0
            swap_rows.append({
                'pool': pool, 'day': day_str, 'source_sha256': tx_sha, 'id': f'sw-{slot}-0', 'signature': sig,
                'event': 'Swap2Evt', 'direction': 'Y_TO_X' if is_buy else 'X_TO_Y', 'source': 'CPI',
                'idlBlob': IDL_BLOB, 'feeToken': 'Y' if is_buy else 'X', 'orderSource': 'BLOCK_SIGNATURES',
                'decodeStatus': 'DECODED_UNVERIFIED', 'amountInRaw': str(sol_vol_raw if is_buy else x_vol_raw),
                'amountOutRaw': str(x_vol_raw if is_buy else sol_vol_raw), 'hostFeeRaw': '0', 'legacyFeeRaw': None,
                'feeBpsFieldRaw': str(10000000 if fee_mult > 0 else 0), 'protocolFeeRaw': str(mm_fee // 20),
                'mmFeeRaw': str(mm_fee), 'amountLeftRaw': '0', 'limitOrderFeeRaw': '0', 'slot': slot,
                'txIndex': 0, 'eventIndex': 0, 'blockTime': bt, 'outerIndex': 0, 'innerIndex': 0,
                'startBinId': active_id, 'endBinId': active_id + (1 if is_buy else -1), 'feeOnInput': True})
            tx_rows.append({
                'pool': pool, 'day': day_str, 'source_sha256': tx_sha, 'signature': sig, 'gapsJson': '[]',
                'decodeStatus': 'DECODED_UNVERIFIED', 'slot': slot, 'blockTime': bt, 'txIndex': 0,
                'swapCount': 1, 'liquidityCount': 0})
            if s_idx % 4 == 0:
                idx_rows.append({
                    'pool': pool, 'day': day_str, 'source_sha256': src_sha,
                    'payloadJson': json.dumps({'address': pool, 'liquidity': '50000'}), 'observedAtMs': obs_ms})
            global_step += 1
        fp = hashlib.sha256(f'{pool}-{day_str}-{profile}-{snapshots_per_day}'.encode()).hexdigest()
        rev_name = f'revision-{fp}'
        rev_dir = study_dir / pool / day_str / rev_name
        rev_dir.mkdir(parents=True, exist_ok=True)
        tables_data = {'bin_snapshots': bin_rows, 'pool_snapshots': pool_rows, 'swaps': swap_rows,
                       'liquidity_events': [], 'transactions': tx_rows, 'indexed': idx_rows}
        files_meta = []
        for kind, schema in SCHEMAS.items():
            pq_path = rev_dir / f'{kind}.parquet'
            tbl = pa.Table.from_pylist(tables_data[kind], schema=schema)
            pq.write_table(tbl, pq_path, compression='zstd')
            files_meta.append({'path': pq_path.name, 'kind': kind, 'rows': tbl.num_rows,
                               'bytes': pq_path.stat().st_size, 'sha256': sha256_file(pq_path)})
        manifest = {
            'schemaVersion': 1, 'kind': 'FORWARD_DAILY_OBSERVATIONS', 'pool': pool, 'day': day_str,
            'createdAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'fingerprint': fp, 'fingerprintVersion': 3,
            'fromMs': day_lo_ms, 'untilMs': day_lo_ms + 86400000, 'partialUtcDay': False,
            'sourceState': {'anchor': anchor_slot, 'watermark': slot, 'indexed': {'n': len(idx_rows)},
                            'snapshots': {'n': len(pool_rows), 'maxSlot': slot},
                            'transactions': {'n': len(tx_rows), 'decoded': len(tx_rows)}, 'nullBlockTime': 0},
            'quality': {'tx_DECODED_UNVERIFIED': len(tx_rows)}, 'files': files_meta,
            'snapshotClock': 'LOCAL_RECEIPT_UTC', 'transactionClock': 'CHAIN_BLOCK_TIME_UTC',
            'historyComplete': False, 'exactReplayReady': False,
            'statisticalSufficiency': 'NOT_ASSESSED', 'rawEvidenceRetainedInSQLite': False}
        m_path = rev_dir / 'manifest.json'
        m_path.write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
        revisions_catalog.append({
            'pool': pool, 'day': day_str, 'revision': rev_name,
            'manifest': f'{pool}/{day_str}/{rev_name}/manifest.json', 'manifestSha256': sha256_file(m_path),
            'sourceState': manifest['sourceState'], 'quality': manifest['quality'],
            'files': files_meta, 'rowsByTable': {k: len(v) for k, v in tables_data.items()}})
    catalog = {
        'schemaVersion': 1, 'kind': 'FORWARD_DATASET_CATALOG', 'study': study_name, 'startedMs': start_ms,
        'pools': [{'pool': pool, 'anchorExclusive': anchor_slot}], 'revisions': revisions_catalog,
        'generatedAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'historyComplete': False,
        'exactReplayReady': False, 'cloudUploadVerified': False,
    }
    (study_dir / 'catalog.json').write_text(json.dumps(catalog, indent=2) + '\n', encoding='utf-8')
    return study_dir
