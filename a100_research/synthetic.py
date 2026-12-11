from __future__ import annotations

import datetime as dt
import hashlib
import json
from pathlib import Path
import pyarrow as pa

from .schemas import IDL_BLOB, sha256_file, write_catalog_json, write_revision_files
from .warehouse import Q64

DEFAULT_POOL = 'HKfE9AfRahft9ZLzGPeigNSGb19FqeauucUuqnAw2Fae'
DEFAULT_MINT_X = 'CUg7AzWL5p8imZVqqdjEPgRhUsXAkBMW5JxkSJ9fpump'
DEFAULT_MINT_Y = 'So11111111111111111111111111111111111111112'
_ARR_PDA = ('8cb7AB4rh9prA5pxCC97aeNhzENXVdRHSC49iqiLUnHy', '79NmUb5hGn5eHZ4RbN21zq32RzXpP2sGkBQTBnA1rcuy')
_sha = lambda s: hashlib.sha256(s.encode()).hexdigest()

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
    revs, aid, slot, tot_s, gs = [], 0, anchor_slot + 10, max(1, days * snapshots_per_day), 0
    fg_x, fg_y = {}, {}
    ux, uy, pd = 10 ** decimals_x, 10 ** decimals_y, 10.0 ** (decimals_x - decimals_y)
    fm, bf = (0, 0) if profile == 'unprofitable_zero_fee' else (1, 10000)
    st_cfg = {'base_factor': str(bf), 'filter_period': 30, 'decay_period': 600, 'reduction_factor': 5000,
              'variable_fee_control': '0', 'max_volatility_accumulator': 350000, 'min_bin_id': -10000,
              'max_bin_id': 10000, 'protocol_share': 500, 'base_fee_power_factor': 0, 'function_type': 0, 'collect_fee_mode': 0}
    for d_idx in range(days):
        dd = base_day + dt.timedelta(days=d_idx)
        ds, dlo = dd.isoformat(), int(dt.datetime.combine(dd, dt.time(), dt.timezone.utc).timestamp() * 1000)
        p_rows, b_rows, sw_rows, tx_rows, ix_rows = [], [], [], [], []
        for si in range(snapshots_per_day):
            slot, oms, ph = slot + 35, dlo + si * 15000 + 500, gs / tot_s
            bt = oms // 1000
            aid += (-int(si % 4 == 0) if profile == 'unprofitable_zero_fee' else
                    int(si % 3 == 0) if 0.25 <= ph < 0.4 else -int(si % 3 == 0) if 0.55 <= ph < 0.65 else (1 if si % 2 == 0 else -1))
            fs = {'static': st_cfg, 'lastUpdatedAtRaw': str(bt), 'poolStatus': 0,
                  'variable': {'volatility_accumulator': '0', 'volatility_reference': '0', 'index_reference': aid, 'last_update_timestamp': str(bt)}}
            ssha = _sha(f'snap-{slot}')
            br = {'pool': pool, 'day': ds, 'source_sha256': ssha, 'idlBlob': IDL_BLOB, 'mintX': mint_x, 'mintY': mint_y,
                  'slot': slot, 'observedAtMs': oms, 'decimalsX': decimals_x, 'decimalsY': decimals_y, 'activeId': aid, 'binStep': bin_step}
            p_rows.append({**br, 'feeStateJson': json.dumps(fs, sort_keys=True), 'decoded_sha256': _sha(f'dec-{slot}'), 'expectedArrays': 2, 'decodedArrays': 2})
            for aidx, aaddr in zip((aid // 70 - 1, aid // 70), _ARR_PDA):
                for i in range(70):
                    bid = aidx * 70 + i
                    rp = max(1, int(round((1.0 + bin_step / 10000.0) ** bid * Q64)))
                    hp = rp / Q64 * pd
                    ax = 0 if bid < aid else int((25.0 if bid > aid else 12.5) / hp * ux)
                    ay = 25 * uy if bid < aid else (0 if bid > aid else int(12.5 * uy))
                    if fm > 0 and abs(bid - aid) <= 6:
                        fg_x[bid] = fg_x.get(bid, 0) + int(0.0025 / hp * ux) * Q64 // 500
                        fg_y[bid] = fg_y.get(bid, 0) + int(0.008 * uy) * Q64 // 500
                    b_rows.append({**br, 'arrayAddress': aaddr, 'amountXRaw': str(ax), 'amountYRaw': str(ay), 'priceQ64Raw': str(rp),
                                   'liquiditySupplyRaw': str(500 * Q64), 'feeXPerTokenRaw': str(fg_x.get(bid, 0)), 'feeYPerTokenRaw': str(fg_y.get(bid, 0)),
                                   'openOrderAmountRaw': None, 'totalProcessingOrderAmountRaw': None, 'processedOrderRemainingAmountRaw': None,
                                   'arrayIndex': aidx, 'arrayVersion': 2, 'binId': bid})
            sig, buy = f'sig{slot}{si:04d}'.ljust(64, '1'), si % 2 == 0
            tsha = _sha(sig)
            hp = max(1, int(round((1.0 + bin_step / 10000.0) ** aid * Q64))) / Q64 * pd
            sv, xv, mmf = 12 * uy, int(12.0 / hp * ux), int(12 * uy * 0.0095) if fm > 0 else 0
            sw_rows.append({'pool': pool, 'day': ds, 'source_sha256': tsha, 'id': f'sw-{slot}-0', 'signature': sig, 'event': 'Swap2Evt',
                            'direction': 'Y_TO_X' if buy else 'X_TO_Y', 'source': 'CPI', 'idlBlob': IDL_BLOB, 'feeToken': 'Y' if buy else 'X',
                            'orderSource': 'BLOCK_SIGNATURES', 'decodeStatus': 'DECODED_UNVERIFIED', 'amountInRaw': str(sv if buy else xv),
                            'amountOutRaw': str(xv if buy else sv), 'hostFeeRaw': '0', 'legacyFeeRaw': None, 'feeBpsFieldRaw': str(10000000 if fm > 0 else 0),
                            'protocolFeeRaw': str(mmf // 20), 'mmFeeRaw': str(mmf), 'amountLeftRaw': '0', 'limitOrderFeeRaw': '0', 'slot': slot,
                            'txIndex': 0, 'eventIndex': 0, 'blockTime': bt, 'outerIndex': 0, 'innerIndex': 0, 'startBinId': aid,
                            'endBinId': aid + (1 if buy else -1), 'feeOnInput': True})
            tx_rows.append({'pool': pool, 'day': ds, 'source_sha256': tsha, 'signature': sig, 'gapsJson': '[]', 'decodeStatus': 'DECODED_UNVERIFIED',
                            'slot': slot, 'blockTime': bt, 'txIndex': 0, 'swapCount': 1, 'liquidityCount': 0})
            if si % 4 == 0:
                ix_rows.append({'pool': pool, 'day': ds, 'source_sha256': ssha, 'payloadJson': json.dumps({'address': pool, 'liquidity': '50000'}), 'observedAtMs': oms})
            gs += 1
        fp = _sha(f'{pool}-{ds}-{profile}-{snapshots_per_day}')
        rn = f'revision-{fp}'
        tdata = {'bin_snapshots': b_rows, 'pool_snapshots': p_rows, 'swaps': sw_rows, 'liquidity_events': [], 'transactions': tx_rows, 'indexed': ix_rows}
        man, mp, fmeta = write_revision_files(study_dir / pool / ds / rn, pool, ds, fp, tdata, dlo, anchor_slot, slot, False)
        revs.append({'pool': pool, 'day': ds, 'revision': rn, 'files': fmeta, 'manifest': f'{pool}/{ds}/{rn}/manifest.json',
                     'manifestSha256': sha256_file(mp), 'sourceState': man['sourceState'], 'quality': man['quality'],
                     'rowsByTable': {k: len(v) for k, v in tdata.items()}})
    write_catalog_json(study_dir, study_name, start_ms, [{'pool': pool, 'anchorExclusive': anchor_slot}], revs)
    return study_dir
