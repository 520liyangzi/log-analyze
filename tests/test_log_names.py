"""Log-family names distinguish semantic suffixes from rotation suffixes."""
import unittest

from archive_layout import infer_meta, legacy_meta
from log_names import logical_log_name, log_kind


class LogNameTests(unittest.TestCase):
    def test_timestamped_and_compressed_root_files_share_a_family(self):
        names = [
            'root.log', 'root.log.gz', 'root.log.1.gz', 'root.log.12',
            'root_20261218121615688+0800.log.gz',
            'root-20261218121615.log', 'root.20261218.log.gz',
            'root_2026-12-18.log.gz', 'root_2026-12-18_12-16-15.log.gz',
            'root.log.2026-12-18.gz', 'root.log.20261218121615688+0800.gz',
            'root.log.2026-12-18.3.gz', 'root_2026-12-18.3.log.gz',
            'root_20261218121615.688+0800.log.gz',
        ]
        for name in names:
            with self.subTest(name=name):
                self.assertEqual(logical_log_name(name), 'root.log')
                self.assertEqual(log_kind(name), 'root')

    def test_named_log_variants_and_non_date_numbers_are_distinct(self):
        cases = {
            'root_temp.log': 'root_temp.log',
            'root_temp.log.gz': 'root_temp.log',
            'root_temp.log.3.gz': 'root_temp.log',
            'root_temp_20261218121615688+0800.log.gz': 'root_temp.log',
            'worker_12.log.gz': 'worker_12.log',
            'worker_12_20261218121615+0800.log.gz': 'worker_12.log',
            'api_v2.log': 'api_v2.log',
            'api_12345678.log': 'api_12345678.log',
            'root_temp_20261399.log': 'root_temp_20261399.log',
            'root.log.backup': 'root.log.backup',
            'root.log.helper.log': 'root.log.helper.log',
        }
        for source, expected in cases.items():
            with self.subTest(source=source):
                self.assertEqual(logical_log_name(source), expected)
        self.assertEqual(log_kind('worker_12.log.gz'), 'worker_12')
        self.assertEqual(log_kind('root_temp_20261218121615688+0800.log.gz'), 'root_temp')

    def test_paths_text_and_system_logs(self):
        cases = {
            r'node\pod\log\root_20261218121615688+0800.log.gz': 'root.log',
            '/pod/log/root_temp.log.3.gz': 'root_temp.log',
            'service_20261218.jsonl.gz': 'service.jsonl',
            'console.out.2.gz': 'console.out',
            'sample_2026-12-18.txt.gz': 'sample.txt',
            'messages.1.gz': 'messages',
            'syslog.2026-12-18.gz': 'syslog',
            'ROOT.LOG.GZ': 'ROOT.log',
        }
        for source, expected in cases.items():
            with self.subTest(source=source):
                self.assertEqual(logical_log_name(source), expected)
        self.assertEqual(log_kind('service_20261218.jsonl.gz'), 'service')

    def test_layout_keeps_physical_file_name_and_fixes_type(self):
        filename = 'root_temp_20261218121615688+0800.log.gz'
        path = 'prod_pod-a/service/pod-a-service/log/' + filename
        meta = legacy_meta(path, ['all.zip', 'node-a.zip'])
        self.assertEqual(meta['kind'], 'root_temp')
        self.assertEqual(meta['filename'], filename)
        self.assertEqual(meta['path'], path)
        self.assertEqual(meta['source'], 'all.zip → node-a.zip → ' + path)
        flexible, _, _ = infer_meta('custom/logs/worker_12.log.gz', ['all.zip'])
        self.assertEqual(flexible['kind'], 'worker_12')


if __name__ == '__main__':
    unittest.main()
