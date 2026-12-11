from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
from pathlib import Path
import re
from typing import Any
import pyarrow as pa
import pyarrow.parquet as pq

IDL_BLOB = '6715f5cf19dffa8651a185ac0dd823218c6a2a75'
POOL_RE, HEX64_RE, DAY_RE = re.compile(r'[1-9A-HJ-NP-Za-km-z]{32,44}'), re.compile(r'[a-f0-9]{64}'), re.compile(r'\d{4}-\d{2}-\d{2}')
KNOWN_QUOTE_MINTS = {
    'So11111111111111111111111111111111111111112': 'SOL',
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 'USDT',
}
_schema = lambda s, i='', b='': pa.schema(
    [(x, pa.string()) for x in ('pool', 'day', 'source_sha256', *s.split())]
    + [(x, pa.int64()) for x in i.split()] + [(x, pa.bool_()) for x in b.split()])
is_strict_int = lambda v: isinstance(v, int) and not isinstance(v, bool)
is_finite_num = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)

def strict_int(v: Any, name: str = 'int') -> int:
    if isinstance(v, bool) or not isinstance(v, int):
        raise ValueError(f'{name} must be integer')
    return v

def write_json(path: Path, payload: Any) -> Path:
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    return path

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1048576), b''):
            h.update(chunk)
    return h.hexdigest()

SCHEMAS: dict[str, pa.Schema] = {
    'bin_snapshots': _schema(
        'idlBlob mintX mintY arrayAddress amountXRaw amountYRaw priceQ64Raw liquiditySupplyRaw feeXPerTokenRaw '
        'feeYPerTokenRaw openOrderAmountRaw totalProcessingOrderAmountRaw processedOrderRemainingAmountRaw',
        'slot observedAtMs decimalsX decimalsY activeId binStep arrayIndex arrayVersion binId'),
    'pool_snapshots': _schema('idlBlob mintX mintY feeStateJson decoded_sha256',
                              'slot observedAtMs decimalsX decimalsY activeId binStep expectedArrays decodedArrays'),
    'swaps': _schema(
        'id signature event direction source idlBlob feeToken orderSource decodeStatus amountInRaw amountOutRaw '
        'feeBpsFieldRaw protocolFeeRaw hostFeeRaw legacyFeeRaw mmFeeRaw amountLeftRaw limitOrderFeeRaw',
        'slot txIndex eventIndex blockTime outerIndex innerIndex startBinId endBinId', 'feeOnInput'),
    'liquidity_events': _schema(
        'id signature event position source idlBlob orderSource decodeStatus amountXRaw amountYRaw withdrawXRaw '
        'withdrawYRaw addXRaw addYRaw feeXRaw feeYRaw',
        'slot txIndex eventIndex blockTime outerIndex innerIndex activeBinId oldMinId oldMaxId newMinId newMaxId'),
    'transactions': _schema('signature decodeStatus gapsJson', 'slot blockTime txIndex swapCount liquidityCount'),
    'indexed': _schema('payloadJson', 'observedAtMs'),
}

def write_revision_files(
    rev_dir: Path, pool: str, day_str: str, fp: str, tdata: dict[str, list[dict[str, Any]]],
    from_ms: int, anchor: int, watermark: int, partial: bool = False,
) -> tuple[dict[str, Any], Path, list[dict[str, Any]]]:
    rev_dir.mkdir(parents=True, exist_ok=True)
    fmeta = []
    for kind, schema in SCHEMAS.items():
        pqp = rev_dir / f'{kind}.parquet'
        tbl = pa.Table.from_pylist(tdata[kind], schema=schema)
        pq.write_table(tbl, pqp, compression='zstd')
        fmeta.append({'path': pqp.name, 'kind': kind, 'rows': tbl.num_rows, 'bytes': pqp.stat().st_size, 'sha256': sha256_file(pqp)})
    dtx = sum(1 for r in tdata['transactions'] if r['decodeStatus'] == 'DECODED_UNVERIFIED')
    manifest = {
        'schemaVersion': 1, 'kind': 'FORWARD_DAILY_OBSERVATIONS', 'pool': pool, 'day': day_str,
        'createdAt': dt.datetime.now(dt.timezone.utc).isoformat(), 'fingerprint': fp, 'fingerprintVersion': 3,
        'fromMs': from_ms, 'untilMs': from_ms + 86400000, 'partialUtcDay': partial, 'files': fmeta,
        'sourceState': {'anchor': anchor, 'watermark': watermark, 'indexed': {'n': len(tdata['indexed'])},
                        'snapshots': {'n': len(tdata['pool_snapshots']), 'maxSlot': watermark},
                        'transactions': {'n': len(tdata['transactions']), 'decoded': dtx}, 'nullBlockTime': 0},
        'quality': {'tx_DECODED_UNVERIFIED': dtx}, 'snapshotClock': 'LOCAL_RECEIPT_UTC',
        'transactionClock': 'CHAIN_BLOCK_TIME_UTC', 'historyComplete': False, 'exactReplayReady': False,
        'statisticalSufficiency': 'NOT_ASSESSED', 'rawEvidenceRetainedInSQLite': False}
    return manifest, write_json(rev_dir / 'manifest.json', manifest), fmeta

def write_catalog_json(study_dir: Path, study_id: str, started_ms: int, pools: list[dict[str, Any]], revs: list[dict[str, Any]]) -> Path:
    return write_json(study_dir / 'catalog.json', {
        'schemaVersion': 1, 'kind': 'FORWARD_DATASET_CATALOG', 'study': study_id, 'startedMs': started_ms,
        'pools': pools, 'revisions': revs, 'generatedAt': dt.datetime.now(dt.timezone.utc).isoformat(),
        'historyComplete': False, 'exactReplayReady': False, 'cloudUploadVerified': False})
