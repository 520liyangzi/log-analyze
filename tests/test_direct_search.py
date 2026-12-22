"""No-index imports retain the same evidence and query semantics as indexed logs."""
import datetime as dt
import gzip
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from urllib.parse import urlencode
from urllib.request import urlopen
import zipfile

from app import Store, make_server
from chat_engine import ChatManager


TRACE = '9124859898865451127'
FIELDS = ('id', 'included', 'patterns', 'node', 'namespace', 'pod', 'service', 'kind', 'line_mode')


def root_line(message, time='12:16:15.688', trace=TRACE, level='INFO', thread='worker-7'):
    return (f'[2026-12-18 {time} +0800] [{trace}] [{trace}] [{level}] [{thread}] '
            f'[Sample.java] [com.example] [run] [125] {message}\n')


def make_archive(path):
    with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED) as outer:
        for node, pod in [('node-a', 'pod-a'), ('node-b', 'pod-b')]:
            nested = io.BytesIO()
            prefix = f'prod_{pod}/service/{pod}-service/log/'
            with zipfile.ZipFile(nested, 'w', compression=zipfile.ZIP_DEFLATED) as inner:
                if node == 'node-a':
                    inner.writestr(prefix + 'root.log',
                        root_line('BEFORE request', '12:16:14.000', trace='other') +
                        root_line('connection failure 中文异常', level='ERROR') +
                        'java.lang.IllegalStateException: nested-marker\n'
                        '\tat com.example.Sample.run(Sample.java:125)\n'
                        'Caused by: timeout\n' +
                        root_line('AFTER request', '12:16:16.000', trace='other'))
                    inner.writestr(prefix + 'root_temp.log', root_line('temp-current'))
                    inner.writestr(prefix + 'root_temp.log.1.gz', gzip.compress(root_line('temp-numeric').encode()))
                    inner.writestr(prefix + 'access.log',
                        '2026-12-18 12:16:15,700 INFO  162 [worker-7][ROOT][][c.h.AccessLogValveExt 28] '
                        '"GET /api/model/map?x=1 HTTP/1.1" 500 14 route-77 3010\n')
                else:
                    inner.writestr(prefix + 'root.log', root_line('downstream response', '12:16:15.690'))
                    inner.writestr(prefix + 'root_temp_20261218121615688+0800.log.gz',
                                   gzip.compress(root_line('temp-timestamp').encode()))
                inner.writestr(prefix + 'root_20261218121615688+0800.log.gz',
                               gzip.compress(root_line('history-root-marker', '12:15:00.000', trace='history').encode()))
            outer.writestr(node + '.zip', nested.getvalue())
        outer.writestr('documentation/readme.md', '# not a log\n')
    return path


class DirectSearchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='logscope direct ')
        self.root = Path(self.temp.name)
        self.store = Store(self.root / 'data')
        self.addCleanup(self.temp.cleanup)
        self.addCleanup(lambda: self.store.pool.shutdown(wait=True))

    def drain(self):
        self.store.pool.submit(lambda: None).result(timeout=20)

    def import_archive(self, mode='direct', modifications=None, source=None):
        source = source or make_archive(self.root / 'all.zip')
        identifier = self.store.submit(source, source.name, review=True)
        self.drain()
        preview = self.store.imports.preview(identifier)
        self.assertEqual(preview['state'], 'review')
        groups = [{key: group[key] for key in FIELDS} for group in preview['groups']]
        if modifications:
            modifications(groups, preview)
        self.store.imports.confirm(dict(dataset=identifier, revision=preview['revision'],
                                       groups=groups, storage_mode=mode))
        self.drain()
        row = next(row for row in self.store.datasets() if row['id'] == identifier)
        self.assertEqual(row['state'], 'ready', row)
        self.assertEqual(row['storage_mode'], mode)
        return identifier

    def search(self, identifier, **params):
        return self.store.search(dict(dataset=identifier, **params))

    @staticmethod
    def comparable(result):
        fields = ('raw', 'line', 'end_line', 'ts', 'trace', 'level', 'thread', 'status', 'duration',
                  'node', 'namespace', 'pod', 'service', 'kind', 'filename', 'path', 'source')
        return [tuple(row.get(field) for field in fields) for row in result['rows']]

    def test_preparation_stores_only_file_manifest_and_keeps_gzip_compressed(self):
        identifier = self.import_archive()
        files = self.store.filters(identifier)
        self.assertEqual(len(files), 8)
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM logs').fetchone()[0], 0)
            for table in self.store.fts_tables:
                self.assertEqual(db.execute(f'SELECT count(*) FROM {table}').fetchone()[0], 0)
        families = {row['logical_filename'] for row in files}
        self.assertEqual(families, {'root.log', 'root_temp.log', 'access.log'})
        directory = self.store.directory / 'direct-logs' / identifier
        self.assertTrue(directory.is_dir())
        self.assertEqual(len([file for file in directory.rglob('*') if file.is_file()]), len(files))
        compressed = [file for file in directory.rglob('*') if file.is_file() and file.read_bytes()[:2] == b'\x1f\x8b']
        self.assertEqual(len(compressed), 4)
        self.assertTrue((self.store.directory / 'archives' / (identifier + '.zip')).is_file())

    def test_rotated_file_families_and_pod_node_filters_do_not_mix_temp_logs(self):
        identifier = self.import_archive()
        roots = self.search(identifier, logical_filename='root.log')
        self.assertEqual(roots['summary']['total'], 6)
        self.assertEqual(roots['summary']['nodes'], 2)
        self.assertTrue(all(row['kind'] == 'root' and 'temp' not in row['filename'] for row in roots['rows']))
        temporary = self.search(identifier, logical_filename='root_temp.log')
        self.assertEqual(temporary['summary']['total'], 3)
        self.assertTrue(all(row['kind'] == 'root_temp' for row in temporary['rows']))
        combined = self.search(identifier, logical_filename='root.log', node='node-a', pod='pod-a',
                               service='service', namespace='prod', kind='root', q='history-root-marker')
        self.assertEqual(combined['summary']['total'], 1)
        row = combined['rows'][0]
        self.assertEqual(row['filename'], 'root_20261218121615688+0800.log.gz')
        self.assertIn('all.zip → node-a.zip → prod_pod-a/service/', row['source'])
        self.assertEqual(self.search(identifier, filename='root_temp*.gz')['summary']['total'], 2)
        self.assertEqual(self.search(identifier, filename='root.log')['summary']['total'], 6)
        self.assertEqual(self.search(identifier, filename='root_temp.log')['summary']['total'], 3)
        self.assertEqual(self.search(identifier, logical_filename='root.log', filename='root_temp*')['summary']['total'], 0)
        self.assertEqual(self.search(identifier, file_id=row['file_id'])['summary']['files'], 1)

    def test_structured_search_literal_matching_and_multiline_evidence(self):
        identifier = self.import_archive()
        error = self.search(identifier, q='nested-marker', level='ERROR')['rows'][0]
        self.assertTrue(str(error['id']).startswith('direct:' + identifier + ':'))
        self.assertEqual((error['line'], error['end_line']), (2, 5))
        self.assertIn('Caused by: timeout', error['raw'])
        self.assertEqual(self.store.record(error['id'], identifier)['raw'], error['raw'])
        context = self.store.context(error['id'], 3)
        self.assertTrue(any('BEFORE request' in row['raw'] for row in context))
        self.assertTrue(any('AFTER request' in row['raw'] for row in context))
        verified = self.store.verify(error['id'])
        self.assertTrue(verified['verified'], verified)
        self.assertEqual(self.search(identifier, q='中文异常')['summary']['total'], 1)
        self.assertEqual(self.search(identifier, q='NESTED-MARKER')['summary']['total'], 1)
        self.assertEqual(self.search(identifier, q='NESTED-MARKER', case='1')['summary']['total'], 0)
        self.assertEqual(self.search(identifier, q='%', logical_filename='root.log')['summary']['total'], 0)
        selected = self.search(identifier, trace=TRACE, node='node-a', kind='root', thread='worker-7',
                               start='2026-12-18 12:16:15.688', end='2026-12-18 12:16:15.688')
        self.assertEqual(selected['summary']['total'], 1)
        self.assertEqual(selected['rows'][0]['id'], error['id'])
        self.assertEqual(self.search(identifier, trace=TRACE[:-1])['summary']['total'], 0)
        with self.assertRaises(ValueError):
            self.search(identifier, start='not a timestamp')

    def test_access_filters_correlation_and_gzip_original_verification(self):
        identifier = self.import_archive()
        access = self.search(identifier, endpoint='/api/model/map', status='5xx', min_duration='3000',
                             access_only='1', thread_id='162', request_key='route-77')
        self.assertEqual(access['summary']['total'], 1)
        anchor = access['rows'][0]
        correlated = self.store.correlate(anchor['id'], seconds=2, same_thread=True, kind='root')
        self.assertEqual(correlated['association'], 'candidate')
        self.assertTrue(any(row['level'] == 'ERROR' for row in correlated['rows']))
        self.assertTrue(all(row['pod'] == 'pod-a' and row['node'] == 'node-a' for row in correlated['rows']))
        historical = self.search(identifier, q='history-root-marker')['rows'][0]
        self.assertTrue(self.store.verify(historical['id'])['verified'])

    def test_direct_and_indexed_results_are_equivalent_with_full_pagination_export(self):
        direct, indexed = self.import_archive(), self.import_archive('indexed')
        for filters in ({}, {'q': 'temp'}, {'q': 'nested-marker'}, {'trace': TRACE},
                        {'logical_filename': 'root.log'}, {'logical_filename': 'root_temp.log'},
                        {'q': 'HISTORY-ROOT-MARKER', 'case': '1'}, {'filename': '*.gz'},
                        {'endpoint': '/api/model/map', 'status': '5xx'},
                        {'start': '2026-12-18 12:16:15.688', 'end': '2026-12-18 12:16:15.700'},
                        {'order': 'errors_slow'}):
            with self.subTest(filters=filters):
                actual, expected = self.search(direct, **filters), self.search(indexed, **filters)
                self.assertEqual(actual['summary'], expected['summary'])
                self.assertEqual(self.comparable(actual), self.comparable(expected))
        expected = self.search(direct)
        ids = []
        for page in range(1, 6):
            ids.extend(row['id'] for row in self.search(direct, size='2', page=str(page))['rows'])
        self.assertEqual(ids, [row['id'] for row in expected['rows']])
        exported = [json.loads(line) for line in self.store.export(dict(dataset=direct))]
        self.assertEqual([row['id'] for row in exported], ids)
        with self.store.connect() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM logs WHERE dataset=?', (direct,)).fetchone()[0], 0)

    def test_restart_and_delete_remove_direct_files_and_reject_stale_evidence(self):
        identifier = self.import_archive()
        first = self.search(identifier, q='nested-marker')['rows'][0]
        self.store.pool.shutdown(wait=True)
        self.store = Store(self.root / 'data')
        restored = self.search(identifier, q='nested-marker')['rows'][0]
        self.assertEqual(restored['id'], first['id'])
        self.assertEqual(self.store.record(first['id'])['raw'], first['raw'])
        self.store.request_delete(identifier)
        self.drain()
        self.assertFalse((self.store.directory / 'direct-logs' / identifier).exists())
        self.assertFalse((self.store.directory / 'archives' / (identifier + '.zip')).exists())
        with self.assertRaises(ValueError):
            self.store.record(first['id'])
        with self.assertRaises(ValueError):
            self.search(identifier, q='nested-marker')

    def test_expiry_cleans_prepared_logs_as_well_as_zip(self):
        identifier = self.import_archive()
        cutoff = dt.datetime(2026, 12, 22, tzinfo=dt.timezone.utc)
        with self.store.connect() as db:
            db.execute('UPDATE datasets SET completed_at=? WHERE id=?',
                       ((cutoff - dt.timedelta(days=1)).isoformat(), identifier))
        outcome = self.store.expire_indexes(cutoff)
        self.assertIn(identifier, outcome['expired_ids'])
        self.assertFalse((self.store.directory / 'direct-logs' / identifier).exists())
        self.assertFalse((self.store.directory / 'archives' / (identifier + '.zip')).exists())
        with self.assertRaises(ValueError):
            self.search(identifier)

    def test_ai_tools_accept_direct_ids_and_keep_session_scope(self):
        identifier = self.import_archive()
        other = self.import_archive()
        chat = ChatManager(self.store)
        self.addCleanup(lambda: chat.projects.pool.shutdown(wait=True))
        self.addCleanup(lambda: chat.close(wait=True))
        session = {'task': {'dataset': identifier}}
        result = chat.execute(session, 'search_logs', {'q': 'nested-marker', 'logical_filename': 'root.log'})
        hit = result['rows'][0]
        context = chat.execute(session, 'log_context', {'id': hit['id'], 'radius': 3})
        self.assertTrue(any('nested-marker' in row['raw'] for row in context['rows']))
        self.assertTrue(chat.execute(session, 'verify_log', {'id': hit['id']})['verified'])
        self.assertTrue(chat.execute(session, 'correlate_logs', {'id': hit['id']})['rows'])
        with self.assertRaises(ValueError):
            chat.execute({'task': {'dataset': other}}, 'log_context', {'id': hit['id']})

    def test_unstructured_chinese_gb18030_and_numeric_family_names(self):
        source = self.root / 'encoding.zip'
        with zipfile.ZipFile(source, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr('logs/worker_12.log.gz', gzip.compress('第一条中文编码异常\n第二条普通记录\n'.encode('gb18030')))
            archive.writestr('logs/worker_13.log', 'UTF-8 中文编码正常\n')
        identifier = self.import_archive(source=source)
        result = self.search(identifier, q='中文编码')
        self.assertEqual(result['summary']['total'], 2)
        selected = self.search(identifier, q='中文编码', logical_filename='worker_12.log')
        self.assertEqual(selected['summary']['total'], 1)
        row = selected['rows'][0]
        self.assertEqual(row['kind'], 'worker_12')
        self.assertIsNone(row['ts'])
        self.assertEqual((row['line'], row['end_line']), (1, 1))
        self.assertTrue(self.store.verify(row['id'])['verified'])

    def test_continuation_http_and_request_id_do_not_override_header_fields(self):
        def source():
            path = self.root / 'continuation.zip'
            with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
                archive.writestr('logs/root.log', root_line('real-error-header', level='ERROR') +
                    'request dump: "GET /api/quoted HTTP/1.1" 500 14 - 9000\n'
                    'Caused by: RequestId=continuation-only stack-marker\n')
            return path
        direct = self.import_archive(source=source())
        indexed = self.import_archive('indexed', source=source())
        for filters in ({'q': 'stack-marker'}, {'endpoint': '/api/quoted'}, {'status': '5xx'},
                        {'request_id': 'continuation-only'}, {'access_only': '1'}):
            with self.subTest(filters=filters):
                actual, expected = self.search(direct, **filters), self.search(indexed, **filters)
                self.assertEqual(actual['summary'], expected['summary'])
                self.assertEqual(self.comparable(actual), self.comparable(expected))
        row = self.search(direct, q='stack-marker')['rows'][0]
        self.assertIn('RequestId=continuation-only', row['raw'])
        self.assertEqual(row['request_id'], '')
        self.assertEqual(row['url'], '')
        self.assertIsNone(row['status'])
        self.assertTrue(self.store.verify(row['id'])['verified'])

    def test_large_result_later_pages_preserve_exact_text_and_order(self):
        source = self.root / 'large-hits.zip'
        count = 128
        with zipfile.ZipFile(source, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr('logs/root.log.gz', gzip.compress(''.join(
                root_line(f'large-hit-{index:04d} ' + 'padding-' * 1600, trace=str(index))
                for index in range(count)).encode()))
        identifier = self.import_archive(source=source)
        result = self.search(identifier, q='large-hit-', page=3, size=50)
        self.assertEqual(result['summary']['total'], count)
        self.assertEqual(len(result['rows']), 28)
        for index, row in enumerate(result['rows'], 100):
            self.assertEqual(row['line'], index + 1)
            self.assertEqual(row['raw'], root_line(f'large-hit-{index:04d} ' + 'padding-' * 1600, trace=str(index)).rstrip('\n'))
        self.assertTrue(self.store.verify(result['rows'][-1]['id'])['verified'])

    def test_missing_prepared_member_is_reported_instead_of_silent_partial_results(self):
        identifier = self.import_archive()
        file = next(row for row in self.store.filters(identifier) if row['filename'] == 'root.log')
        (self.store.directory / file['direct_path']).unlink()
        with self.assertRaisesRegex(ValueError, '不存在|清理|失败'):
            self.search(identifier, q='history-root-marker')
        # A file-scoped query remains useful when the missing file is outside its range.
        self.assertEqual(self.search(identifier, logical_filename='root_temp.log')['summary']['total'], 3)

    def test_confirmed_directory_labels_and_line_mode_are_respected(self):
        def edit(groups, preview):
            for group in groups:
                if group['node'] == 'node-a':
                    group.update(node='manually-set-node', pod='manually-set-pod', kind='custom',
                                 patterns='root.log', line_mode='lines')
                else:
                    group['included'] = False
        identifier = self.import_archive(modifications=edit)
        result = self.search(identifier, q='nested-marker', node='manually-set-node', pod='manually-set-pod', kind='custom')
        self.assertEqual(result['summary']['total'], 1)
        self.assertEqual(result['rows'][0]['line'], 3)
        self.assertEqual(result['rows'][0]['end_line'], 3)
        self.assertEqual(result['rows'][0]['level'], '')
        self.assertEqual(self.search(identifier)['summary']['files'], 1)


class DirectHttpTests(unittest.TestCase):
    def test_http_evidence_endpoints_accept_opaque_string_ids(self):
        with tempfile.TemporaryDirectory(prefix='logscope direct http ') as temporary:
            root = Path(temporary)
            server = make_server(root / 'data', 0)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base = 'http://127.0.0.1:' + str(server.server_port)
            try:
                identifier = server.store.submit(make_archive(root / 'all.zip'), 'all.zip', review=True)
                server.store.pool.submit(lambda: None).result(timeout=20)
                plan = server.store.imports.preview(identifier)
                server.store.imports.confirm(dict(dataset=identifier, revision=plan['revision'], storage_mode='direct',
                    groups=[{key: group[key] for key in FIELDS} for group in plan['groups']]))
                server.store.pool.submit(lambda: None).result(timeout=20)
                def get(endpoint, **params):
                    with urlopen(base + endpoint + '?' + urlencode(params), timeout=20) as response:
                        return json.load(response)
                results = get('/api/search', dataset=identifier, q='nested-marker')
                hit = results['rows'][0]
                self.assertTrue(str(hit['id']).startswith('direct:'))
                self.assertEqual(get('/api/record', id=hit['id'], dataset=identifier)['id'], hit['id'])
                self.assertTrue(get('/api/context', id=hit['id']))
                self.assertTrue(get('/api/verify', id=hit['id'])['verified'])
                self.assertTrue(get('/api/correlate', id=hit['id'])['rows'])
            finally:
                server.shutdown()
                server.server_close()
                thread.join()
                server.store.pool.shutdown(wait=True)


if __name__ == '__main__':
    unittest.main()
