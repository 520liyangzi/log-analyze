"""Search confirmed ZIP members without parsing or indexing their log bodies.

ZIP containers are unpacked once into server-owned numeric paths. GZIP members
stay compressed. Queries stream the selected members, parse only candidate
records and spill matching rows to a short-lived SQLite result sorter. That
sorter has no full-text index and is removed as soon as the response/export ends.
"""
import contextlib
import datetime as dt
import gzip
from functools import lru_cache
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sqlite3
import tempfile
import time
import zipfile
import zlib

from archive_layout import build_resolver
from log_names import logical_log_name
from index_retention import IndexMaintenance


_ID = re.compile(r'direct:([a-f0-9]{32}):([1-9][0-9]*):([1-9][0-9]*)\Z')
_ASCII_LOWER = str.maketrans('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
_SOURCE_FIELDS = ('node', 'namespace', 'pod', 'service', 'kind', 'filename', 'archive', 'path', 'source')


class DirectSearch:
    def __init__(self, store, parse_line, timestamp, stamp_pattern):
        self.store = store
        self.parse_line = parse_line
        self.timestamp = timestamp
        self.stamp_pattern = stamp_pattern
        self.directory = store.directory / 'direct-logs'
        self.directory.mkdir(exist_ok=True)
        self.active_counts = {}

    def busy(self, identifier):
        with self.store.access_lock:
            return self.active_counts.get(identifier, 0) > 0

    @contextlib.contextmanager
    def _reading(self, identifier):
        # Admit readers and deletion/retention under the same short lock. The
        # expensive scan holds no SQL connection or global lifecycle lock.
        with self.store.lifecycle_lock:
            with self.store.access_lock:
                if self.store.maintenance_owner is not None:
                    raise IndexMaintenance('正在维护日志数据库，请稍后重试直接搜索')
                self.store.connections += 1
                self.active_counts[identifier] = self.active_counts.get(identifier, 0) + 1
        try:
            yield
        finally:
            with self.store.access_lock:
                self.store.connections -= 1
                remaining = self.active_counts[identifier] - 1
                if remaining:
                    self.active_counts[identifier] = remaining
                else:
                    self.active_counts.pop(identifier, None)

    def _dataset_directory(self, identifier):
        if not isinstance(identifier, str) or not re.fullmatch(r'[a-f0-9]{32}', identifier):
            raise ValueError('日志包标识无效')
        destination = self.directory / identifier
        if self.directory.is_symlink() or destination.is_symlink():
            raise ValueError('直接搜索目录来源不正确')
        return destination

    def prepare(self, identifier, path, name, encoding, offset, unit, plan):
        """Publish a searchable file catalog; never parse a line or insert logs."""
        stats = dict(files=0, records=0, bytes=0, entries=0, stage='preparing_direct')
        maximum = int(os.getenv('LOG_MAX_EXPANDED_GB', '20')) * 1024 ** 3
        started = time.monotonic()
        destination = None
        actual_paths = set()
        listed_paths = set()
        warnings = []
        audit = dict(record_count_known=False, manifest_present=False, layout_confirmed=True,
                     layout_revision=plan.get('revision'),
                     selected_directories=sum(bool(group.get('included')) for group in plan['groups']))

        def progress(current=''):
            self.store.progress[identifier] = dict(stats, current=current,
                elapsed_seconds=round(time.monotonic() - started, 1),
                message='正在展开所选 ZIP 日志文件；GZIP 保持压缩，不建立全文索引')

        try:
            destination = self._dataset_directory(identifier)
            resolver = build_resolver(plan)
            # Omit unrelated nested ZIPs, while retaining the exact source chain.
            nested_prefixes = set()
            for group in plan['groups']:
                if group.get('included'):
                    chain = group['archive_chain']
                    for index in range(2, len(chain) + 1):
                        nested_prefixes.add(tuple(chain[:index]))
            if destination.exists():
                shutil.rmtree(destination)
            destination.mkdir(parents=True)
            with self.store.connect() as db:
                # Reconfirmation after an interrupted import must replace old rows.
                prior = db.execute('SELECT index_version FROM datasets WHERE id=?', (identifier,)).fetchone()
                table = self.store.fts_table(prior['index_version']) if prior else ''
                if table:
                    db.execute(f'DELETE FROM {table} WHERE rowid IN (SELECT id FROM logs WHERE dataset=?)', (identifier,))
                db.execute('DELETE FROM logs WHERE dataset=?', (identifier,))
                db.execute('DELETE FROM files WHERE dataset=?', (identifier,))
                db.execute("UPDATE datasets SET files=0,records=0,error='',warnings='[]',audit='{}',"
                           "storage_mode='direct',encoding=?,offset=?,unit=? WHERE id=?",
                           (encoding, offset, unit, identifier))
                db.commit()
                progress()

                def copy_member(source, target, limit):
                    copied = 0
                    while chunk := source.read(1024 * 1024):
                        copied += len(chunk)
                        stats['bytes'] += len(chunk)
                        if copied > limit or stats['bytes'] > maximum:
                            raise ValueError('日志包展开大小超过 LOG_MAX_EXPANDED_GB 限制')
                        target.write(chunk)
                    return copied

                def walk(archive, chain, depth=0):
                    if depth > 4:
                        raise ValueError('压缩嵌套层数超过 4 层')
                    seen = set()
                    for item in archive.infolist():
                        stats['entries'] += 1
                        if stats['entries'] > 100000:
                            raise ValueError('压缩包文件条目超过 100000')
                        if item.is_dir():
                            continue
                        normalized = str(PurePosixPath(item.filename.replace('\\', '/')))
                        if normalized in seen:
                            raise ValueError('压缩包包含重名成员，无法唯一确认来源：' + item.filename)
                        seen.add(normalized)
                        if item.flag_bits & 1:
                            raise ValueError('暂不支持加密 ZIP')
                        if item.file_size > maximum:
                            raise ValueError('压缩成员超过展开限制')
                        if item.filename.lower().endswith('.zip'):
                            child = [*chain, item.filename]
                            if tuple(child) not in nested_prefixes:
                                continue
                            progress(item.filename)
                            with archive.open(item) as source, tempfile.TemporaryFile() as temporary:
                                copy_member(source, temporary, item.file_size)
                                temporary.seek(0)
                                with zipfile.ZipFile(temporary) as nested:
                                    walk(nested, child, depth + 1)
                            continue
                        selected = resolver(item.filename, chain)
                        if not selected:
                            continue
                        meta, line_mode = selected
                        cursor = db.execute('INSERT INTO files(dataset,node,namespace,pod,service,kind,filename,archive,path,source,encoding,archive_chain,line_mode) '
                            'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
                            (identifier, *[meta[key] for key in _SOURCE_FIELDS], encoding, json.dumps(chain), line_mode))
                        fid = cursor.lastrowid
                        relative = f'direct-logs/{identifier}/{fid}'
                        with archive.open(item) as source, (destination / str(fid)).open('wb') as target:
                            copy_member(source, target, item.file_size)
                        db.execute('UPDATE files SET direct_path=?,logical_filename=? WHERE id=?',
                                   (relative, logical_log_name(meta['filename']), fid))
                        stats['files'] += 1
                        actual_paths.add('/'.join([*chain[1:], meta['path']]).replace('\\', '/'))
                        progress(meta['filename'])

                with zipfile.ZipFile(path) as archive:
                    if 'fileList.txt' in archive.namelist():
                        audit['manifest_present'] = True
                        with archive.open('fileList.txt') as manifest:
                            content = manifest.read(8 * 1024 * 1024 + 1)
                        if len(content) > 8 * 1024 * 1024:
                            warnings.append('fileList.txt 超过 8 MB，未核对清单；实际日志仍按确认目录处理。')
                            audit['manifest_checked'] = False
                        else:
                            listed_paths = {line.strip().replace('\\', '/').removeprefix('./')
                                for line in content.decode('utf-8-sig', errors='replace').splitlines() if line.strip()}
                            audit['manifest_checked'] = True
                    walk(archive, [name])
                if stats['files'] != resolver.file_count:
                    raise ValueError('已确认的日志文件与当前 ZIP 不一致，请重新扫描目录')
                if not stats['files']:
                    raise ValueError('没有匹配到可搜索的日志文件，请检查目录和文件匹配规则')
                original = self.store.directory / 'archives' / (identifier + '.zip')
                if Path(path).resolve() != original.resolve():
                    shutil.move(str(path), str(original))
                audit.update(actual_files=len(actual_paths), listed_files=len(listed_paths))
                if audit.get('manifest_checked'):
                    known = {'/'.join([*group['archive_chain'][1:], file['path']]).replace('\\', '/')
                             for group in plan['groups'] for file in group['files']}
                    excluded = listed_paths & (known - actual_paths)
                    missing = sorted(listed_paths - actual_paths - excluded)
                    unlisted = sorted(actual_paths - listed_paths)
                    audit.update(excluded_by_layout_count=len(excluded), missing_count=len(missing),
                                 unlisted_count=len(unlisted), missing=missing[:100], unlisted=unlisted[:100])
                    if missing or unlisted:
                        warnings.append(f'清单核对：{len(missing)} 个清单路径未导入，{len(unlisted)} 个实际日志不在清单中。')
                db.execute("UPDATE datasets SET state='ready',files=?,records=0,warnings=?,parser_version=2,audit=?,completed_at=? WHERE id=?",
                    (stats['files'], json.dumps(warnings, ensure_ascii=False), json.dumps(audit, ensure_ascii=False),
                     dt.datetime.now(dt.timezone.utc).isoformat(), identifier))
        except Exception as exc:
            if destination is not None and destination.exists() and not destination.is_symlink():
                shutil.rmtree(destination)
            with self.store.connect() as db:
                db.execute('DELETE FROM files WHERE dataset=?', (identifier,))
                db.execute("UPDATE datasets SET state='failed',files=0,records=0,error=? WHERE id=?", (str(exc), identifier))
        finally:
            self.store.progress.pop(identifier, None)

    def _scope(self, identifier):
        with self.store.connect() as db:
            self.store.require_ready(db, identifier)
            row = db.execute('SELECT storage_mode,encoding,offset,unit FROM datasets WHERE id=?', (identifier,)).fetchone()
            if row['storage_mode'] != 'direct':
                raise ValueError('此日志包不是直接搜索模式')
            files = [dict(item) for item in db.execute('SELECT * FROM files WHERE dataset=? ORDER BY id', (identifier,))]
        return dict(row), files

    def _file_path(self, file):
        directory = self._dataset_directory(file['dataset'])
        expected = f"direct-logs/{file['dataset']}/{file['id']}"
        path = directory / str(file['id'])
        if (file.get('direct_path') != expected or path.is_symlink() or not path.is_file()
                or path.resolve().parent != directory.resolve()):
            raise ValueError('直接搜索的日志文件不存在或已被清理，请重新导入：' + file['source'])
        return path

    @staticmethod
    def _decode(raw, encoding):
        if encoding == 'auto':
            try:
                return raw.decode('utf-8-sig')
            except UnicodeDecodeError:
                return raw.decode('gb18030', errors='replace')
        return raw.decode(encoding, errors='replace')

    @staticmethod
    @lru_cache(maxsize=512)
    def _valid_date(date):
        try:
            dt.date.fromisoformat(date)
            return True
        except ValueError:
            return False

    def _has_timestamp(self, value, offset):
        # Record grouping only needs a valid timestamp, not epoch conversion.
        # Cache date validation and check time ranges to avoid creating datetime
        # and timezone objects for every nonmatching line of a large log.
        match = self.stamp_pattern.match(value)
        if not match:
            return False
        raw = match[1]
        date_length = 10 if raw[4] == '-' else 8
        date = raw[:date_length]
        if date_length == 8:
            date = date[:4] + '-' + date[4:6] + '-' + date[6:]
        clock = raw[date_length + 1:]
        zone = match[2] or offset
        return (self._valid_date(date) and int(clock[:2]) < 24 and int(clock[3:5]) < 60
                and int(clock[6:8]) < 60 and int(zone[1:3]) * 60 + int(zone[3:5]) < 1440)

    def _raw_records(self, file, settings, budget):
        """Yield (first physical line, last physical line, normalized text)."""
        path = self._file_path(file)
        max_record = int(os.getenv('LOG_MAX_RECORD_MB', '8')) * 1024 ** 2
        maximum = int(os.getenv('LOG_MAX_EXPANDED_GB', '20')) * 1024 ** 3
        lines_mode = file.get('line_mode') == 'lines'
        pending, start, end, length, timed = [], 0, 0, 0, False
        with contextlib.ExitStack() as stack:
            source = stack.enter_context(path.open('rb'))
            if file['filename'].lower().endswith('.gz'):
                source = stack.enter_context(gzip.GzipFile(fileobj=source))
            try:
                for number, raw in enumerate(iter(lambda: source.readline(max_record + 1), b''), 1):
                    budget[0] += len(raw)
                    if budget[0] > maximum:
                        raise ValueError('直接搜索累计读取超过 LOG_MAX_EXPANDED_GB，请缩小文件范围')
                    if len(raw) > max_record:
                        raise ValueError('单行日志超过 LOG_MAX_RECORD_MB 限制')
                    if b'\x00' in raw:
                        raise ValueError('所选文件包含二进制内容：' + file['source'])
                    value = self._decode(raw, file.get('encoding') or settings['encoding']).rstrip('\r\n')
                    if lines_mode:
                        yield number, number, value
                        continue
                    current_timed = self._has_timestamp(value, settings['offset'])
                    if current_timed or not pending or not timed:
                        if pending:
                            yield start, end, '\n'.join(pending)
                        pending, start, length, timed = [value], number, len(raw), current_timed
                    else:
                        pending.append(value)
                        length += len(raw)
                    end = number
                    if length > max_record:
                        raise ValueError('单条多行日志超过 LOG_MAX_RECORD_MB 限制')
                if pending:
                    yield start, end, '\n'.join(pending)
            except (OSError, EOFError, zlib.error) as exc:
                raise ValueError('读取日志文件失败（可能已删除或压缩文件损坏）：' + file['source']) from exc

    def _row(self, file, settings, first, last, raw):
        # Continuation lines belong to the raw evidence, not its header fields.
        # Indexed import parses the first physical line only; quoted HTTP or
        # RequestId text inside a stack trace must not change this record's type.
        row = self.parse_line(raw.split('\n', 1)[0], settings['offset'], settings['unit'])
        row.update(id=f"direct:{file['dataset']}:{file['id']}:{first}", dataset=file['dataset'],
                   file_id=file['id'], line=first, end_line=last, raw=raw,
                   encoding=file.get('encoding') or settings['encoding'], archive_chain=file['archive_chain'],
                   logical_filename=logical_log_name(file['filename']),
                   **{key: file[key] for key in _SOURCE_FIELDS})
        return row

    def _selection(self, params, files):
        # Use the same SQLite GLOB semantics as indexed searches, including
        # bracket ranges and ^ negation (Python fnmatch uses ! negation).
        clauses, values = ['dataset=?'], [params.get('dataset', '')]
        for key in ('node', 'pod', 'namespace', 'service', 'kind', 'logical_filename'):
            if params.get(key):
                clauses.append(key + '=?')
                values.append(params[key])
        if params.get('file_id'):
            clauses.append('id=?')
            values.append(int(params['file_id']))
        if params.get('filename'):
            clauses.append('(filename GLOB ? OR logical_filename GLOB ?)')
            values.extend([params['filename'], params['filename']])
        with self.store.connect() as db:
            selected = {row[0] for row in db.execute('SELECT id FROM files WHERE ' + ' AND '.join(clauses), values)}
        return [file for file in files if file['id'] in selected]

    def _matcher(self, params):
        keyword = params.get('q', '')
        if len(keyword) > 2000:
            raise ValueError('搜索词最多 2000 个字符')
        sensitive = params.get('case') == '1'
        needle = keyword if sensitive else keyword.translate(_ASCII_LOWER)
        boundaries = {}
        for key in ('start', 'end'):
            if params.get(key):
                try:
                    value = self.timestamp(params[key])
                except (ValueError, OverflowError):
                    raise ValueError('时间格式不正确') from None
                if value is None:
                    raise ValueError('时间格式不正确')
                boundaries[key] = value
        status = params.get('status')
        status_range = None
        if status:
            status_range = ((int(status[0]) * 100, int(status[0]) * 100 + 99)
                            if re.fullmatch(r'[1-5]xx', status) else (int(status), int(status)))
        minimum = float(params['min_duration']) if params.get('min_duration') else None
        endpoint = params.get('endpoint', '').split('?', 1)[0]
        equal = [(key, params[key]) for key in ('trace','thread','thread_id','level','route_id','request_id') if params.get(key)]

        def raw_matches(raw):
            return not needle or needle in (raw if sensitive else raw.translate(_ASCII_LOWER))

        def parsed_matches(row):
            if any(row[key] != value for key, value in equal):
                return False
            key = params.get('request_key')
            if key and key not in (row['route_id'], row['request_id']):
                return False
            if endpoint and row['url'].split('?', 1)[0] != endpoint:
                return False
            if 'start' in boundaries and (row['ts'] is None or row['ts'] < boundaries['start']):
                return False
            if 'end' in boundaries and (row['ts'] is None or row['ts'] > boundaries['end']):
                return False
            if params.get('access_only') == '1' and not row['method']:
                return False
            if status_range and (row['status'] is None or not status_range[0] <= row['status'] <= status_range[1]):
                return False
            if minimum is not None and (row['duration'] is None or row['duration'] < minimum):
                return False
            return True
        return raw_matches, parsed_matches

    @contextlib.contextmanager
    def _results(self, params, include_body=False):
        with self._reading(params.get('dataset', '')):
            with self._query_results(params, include_body) as result:
                yield result

    @contextlib.contextmanager
    def _query_results(self, params, include_body=False):
        settings, files = self._scope(params.get('dataset', ''))
        selected = self._selection(params, files)
        raw_matches, parsed_matches = self._matcher(params)
        # SQLite is used only as a bounded-memory sorter for this one query's
        # matches. No input log records or FTS index are persisted here.
        with tempfile.TemporaryDirectory(prefix='logscope-query-') as temporary:
            db = sqlite3.connect(str(Path(temporary) / 'matches.sqlite3'))
            try:
                db.execute('PRAGMA journal_mode=OFF')
                db.execute('PRAGMA synchronous=OFF')
                db.execute('PRAGMA cache_size=-4096')
                db.execute('PRAGMA temp_store=FILE')
                db.execute('CREATE TABLE matches(seq INTEGER PRIMARY KEY,ts INTEGER,status INTEGER,duration REAL,file_id INTEGER,line INTEGER,end_line INTEGER,body TEXT)')
                summary = dict(total=0, nodes=0, pods=0, files=0, errors=None, avg_duration=None)
                nodes, pods, matched_files = set(), set(), set()
                duration_sum, duration_count, error_count = 0.0, 0, 0
                buffer, buffer_bytes, body_budget, budget = [], 0, 4 * 1024 * 1024, [0]
                for file in selected:
                    for first, last, raw in self._raw_records(file, settings, budget):
                        if not raw_matches(raw):
                            continue
                        row = self._row(file, settings, first, last, raw)
                        if not parsed_matches(row):
                            continue
                        summary['total'] += 1
                        nodes.add(file['node'])
                        pods.add(file['namespace'] + '/' + file['pod'])
                        matched_files.add(file['id'])
                        if (row['status'] is not None and row['status'] >= 400) or row['level'] in ('ERROR', 'FATAL'):
                            error_count += 1
                        if row['duration'] is not None:
                            duration_sum += row['duration']
                            duration_count += 1
                        # A broad query keeps compact locators, not another copy
                        # of every raw log. Cache at most 4 MB of result bodies;
                        # uncached rows on the requested page are reread in one
                        # pass per file after the sorter selects their locators.
                        body = json.dumps(row, ensure_ascii=False) if include_body or body_budget > 0 else ''
                        if not include_body:
                            body_budget -= len(body) * 4
                            if body_budget < 0:
                                body = ''
                        buffer.append((summary['total'], row['ts'], row['status'], row['duration'],
                                       file['id'], first, last, body))
                        buffer_bytes += len(body) * 4
                        if len(buffer) >= 1000 or buffer_bytes >= 4 * 1024 * 1024:
                            db.executemany('INSERT INTO matches VALUES(?,?,?,?,?,?,?,?)', buffer)
                            buffer.clear()
                            buffer_bytes = 0
                if buffer:
                    db.executemany('INSERT INTO matches VALUES(?,?,?,?,?,?,?,?)', buffer)
                summary.update(nodes=len(nodes), pods=len(pods), files=len(matched_files),
                               errors=error_count if summary['total'] else None,
                               avg_duration=duration_sum / duration_count if duration_count else None)
                # Refuse a result when deletion/expiry raced with a running scan.
                with self.store.connect() as source:
                    self.store.require_ready(source, params.get('dataset', ''))
                order = ('(status>=400) DESC,duration DESC,ts,seq' if params.get('order') == 'errors_slow'
                         else 'ts IS NULL,ts,seq')
                yield db, order, summary, settings, selected
            finally:
                db.close()

    def search(self, params):
        before = time.monotonic()
        page = max(1, int(params.get('page', 1)))
        size = min(200, max(1, int(params.get('size', 50))))
        with self._results(params) as (db, order, summary, settings, files):
            selected = db.execute('SELECT file_id,line,end_line,body FROM matches ORDER BY ' + order + ' LIMIT ? OFFSET ?',
                                  (size, (page - 1) * size)).fetchall()
            materialized = {}
            wanted = {}
            for file_id, first, last, body in selected:
                if body:
                    materialized[(file_id, first)] = json.loads(body)
                else:
                    wanted.setdefault(file_id, set()).add(first)
            budget = [0]
            for file in files:
                remaining = wanted.get(file['id'])
                if not remaining:
                    continue
                for first, last, raw in self._raw_records(file, settings, budget):
                    if first in remaining:
                        materialized[(file['id'], first)] = self._row(file, settings, first, last, raw)
                        remaining.remove(first)
                        if not remaining:
                            break
                if remaining:
                    raise ValueError('日志文件在搜索过程中发生变化，请重新导入')
            rows = [materialized[(file_id, first)] for file_id, first, _, _ in selected]
        return dict(rows=rows, summary=summary, page=page, size=size,
                    elapsed_ms=round((time.monotonic() - before) * 1000), fts=False, storage_mode='direct')

    @staticmethod
    def is_id(identifier):
        return isinstance(identifier, str) and identifier.startswith('direct:')

    def _record_source(self, identifier, dataset=None):
        match = _ID.fullmatch(str(identifier))
        if not match:
            raise ValueError('日志证据标识无效')
        package, fid, line = match.groups()
        if dataset and dataset != package:
            raise ValueError('此证据不属于原排查日志包')
        settings, files = self._scope(package)
        file = next((item for item in files if item['id'] == int(fid)), None)
        if not file:
            raise ValueError('日志文件不存在或已清理，请重新导入')
        return settings, file, int(line)

    def record(self, identifier, dataset=None):
        match = _ID.fullmatch(str(identifier))
        if not match:
            raise ValueError('日志证据标识无效')
        with self._reading(match[1]):
            return self._record(identifier, dataset)

    def _record(self, identifier, dataset=None):
        settings, file, target = self._record_source(identifier, dataset)
        for first, last, raw in self._raw_records(file, settings, [0]):
            if first == target:
                return self._row(file, settings, first, last, raw)
            if first > target:
                break
        raise ValueError('日志记录不存在或行号无效')

    def context(self, identifier, radius=10):
        match = _ID.fullmatch(str(identifier))
        if not match:
            raise ValueError('日志证据标识无效')
        with self._reading(match[1]):
            return self._context(identifier, radius)

    def _context(self, identifier, radius=10):
        settings, file, target = self._record_source(identifier)
        radius = max(0, min(200, int(radius)))
        rows, anchor_end = [], None
        for first, last, raw in self._raw_records(file, settings, [0]):
            if first == target:
                anchor_end = last
            if first >= max(1, target - radius):
                if anchor_end is not None and first > anchor_end + radius:
                    break
                rows.append(self._row(file, settings, first, last, raw))
            if first > target and anchor_end is None:
                break
        if anchor_end is None:
            raise ValueError('日志记录不存在或行号无效')
        return rows

    def export(self, params):
        # Match the indexed export's chronological order regardless of UI order.
        with self._results(dict(params, order='time'), include_body=True) as (db, order, _, _settings, _files):
            for row in db.execute('SELECT body FROM matches ORDER BY ' + order):
                yield (row[0] + '\n').encode('utf-8')
