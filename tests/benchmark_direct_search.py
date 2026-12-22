"""Reproducible synthetic direct-search timing; not a production guarantee.

    python tests/benchmark_direct_search.py
    python tests/benchmark_direct_search.py --records 115429 --files 109 --compare-indexed

No model, network, or platform credentials are used. All generated archives,
prepared logs and databases live in a TemporaryDirectory and are removed.
"""
import argparse
import gzip
import io
import json
from pathlib import Path
import random
import shutil
import statistics
import sys
import tempfile
import time
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import Store


MARKER = 'direct-search-benchmark-only-two-hits'
FIELDS = ('id', 'included', 'patterns', 'node', 'namespace', 'pod', 'service', 'kind', 'line_mode')


def fixture(path, records, files):
    randomizer = random.Random(20261222)
    expanded_bytes = 0
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as outer:
        for node in range(3):
            nested = io.BytesIO()
            with zipfile.ZipFile(nested, 'w', zipfile.ZIP_DEFLATED) as inner:
                for index in range(node, files, 3):
                    count = records // files + (index < records % files)
                    pod = f'pod-{index // 6:03d}'
                    name = ('root.log', 'root_temp.log', 'access.log', 'run.log',
                            'root_20261218121615688+0800.log.gz', 'interface.log.gz')[index % 6]
                    member = f'ns_{pod}/service/{pod}-service/log/{name}'
                    content = io.BytesIO()
                    for position in range(count):
                        is_hit = (index == 0 and position == 0) or (index == files - 1 and position == count - 1)
                        message = MARKER if is_hit else 'request completed normally'
                        row = (f'[2026-12-18 12:16:{position % 60:02d}.{position % 1000:03d} +0800] '
                               f'[{9124859898865451127 + index}] [{9124859898865451127 + index}] '
                               '[INFO] [http-nio-uds-exec-9] [Sample.java] [com.example] [query] [125] '
                               f'{message} sequence={position} payload={randomizer.getrandbits(64):016x}\n').encode()
                        expanded_bytes += len(row)
                        content.write(row)
                    data = content.getvalue()
                    inner.writestr(member, gzip.compress(data, mtime=0) if name.endswith('.gz') else data)
            outer.writestr(f'node-{node}.zip', nested.getvalue())
    return expanded_bytes


def run(root, source, mode):
    archive = root / (mode + '.zip')
    shutil.copyfile(source, archive)
    store = Store(root / (mode + '-data'))
    try:
        started = time.perf_counter()
        identifier = store.submit(archive, archive.name, review=True)
        store.pool.submit(lambda: None).result(timeout=600)
        scanned = time.perf_counter()
        plan = store.imports.preview(identifier)
        if plan['state'] != 'review':
            raise RuntimeError(plan)
        groups = [{field: group[field] for field in FIELDS} for group in plan['groups']]
        for group in groups:
            group['line_mode'] = 'auto'
        store.imports.confirm(dict(dataset=identifier, revision=plan['revision'], groups=groups, storage_mode=mode))
        store.pool.submit(lambda: None).result(timeout=600)
        prepared = time.perf_counter()
        dataset = next(item for item in store.datasets() if item['id'] == identifier)
        if dataset['state'] != 'ready':
            raise RuntimeError(dataset)
        timings = []
        for _ in range(3):
            before = time.perf_counter()
            result = store.search(dict(dataset=identifier, q=MARKER))
            timings.append(round((time.perf_counter() - before) * 1000, 1))
            assert result['summary']['total'] == 2, result['summary']
        with store.connect() as db:
            indexed_records = db.execute('SELECT COUNT(*) FROM logs WHERE dataset=?', (identifier,)).fetchone()[0]
            db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        direct_root = store.directory / 'direct-logs'
        direct_bytes = sum(path.stat().st_size for path in direct_root.rglob('*') if path.is_file())
        return dict(mode=mode, files=dataset['files'], indexed_records=indexed_records,
                    directory_scan_ms=round((scanned - started) * 1000, 1),
                    preparation_ms=round((prepared - scanned) * 1000, 1),
                    sparse_search_ms=timings, sparse_search_median_ms=statistics.median(timings),
                    matches=2, database_bytes=store.database.stat().st_size, prepared_file_bytes=direct_bytes)
    finally:
        store.pool.shutdown(wait=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--records', type=int, default=115429)
    parser.add_argument('--files', type=int, default=109)
    parser.add_argument('--compare-indexed', action='store_true')
    args = parser.parse_args()
    if args.files < 2 or args.records < args.files:
        parser.error('records must be >= files and files must be >= 2')
    with tempfile.TemporaryDirectory(prefix='logscope-benchmark-') as temporary:
        root = Path(temporary)
        archive = root / 'synthetic-source.zip'
        expanded = fixture(archive, args.records, args.files)
        report = dict(synthetic=True, records=args.records, files=args.files,
                      source_zip_bytes=archive.stat().st_size, uncompressed_log_bytes=expanded,
                      results=[run(root, archive, 'direct')])
        if args.compare_indexed:
            report['results'].append(run(root, archive, 'indexed'))
        print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
