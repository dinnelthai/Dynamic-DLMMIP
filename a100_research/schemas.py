from __future__ import annotations

import math
import re
from typing import Any
import pyarrow as pa

IDL_BLOB = '6715f5cf19dffa8651a185ac0dd823218c6a2a75'
POOL_RE = re.compile(r'[1-9A-HJ-NP-Za-km-z]{32,44}')
HEX64_RE = re.compile(r'[a-f0-9]{64}')
DAY_RE = re.compile(r'\d{4}-\d{2}-\d{2}')
KNOWN_QUOTE_MINTS: dict[str, str] = {
    'So11111111111111111111111111111111111111112': 'SOL',
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 'USDT',
}
def _schema(strs: str, ints: str = '', bools: str = '') -> pa.Schema:
    return pa.schema([(x, pa.string()) for x in ('pool', 'day', 'source_sha256', *strs.split())]
                     + [(x, pa.int64()) for x in ints.split()] + [(x, pa.bool_()) for x in bools.split()])

def is_strict_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)

def strict_int(v: Any, name: str = 'int') -> int:
    if isinstance(v, bool) or not isinstance(v, int):
        raise ValueError(f'{name} must be integer')
    return v

def is_finite_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)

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
