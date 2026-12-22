"""Conservative names for log families, separate from immutable source names.

Only recognized rotation suffixes are removed.  In particular, ``root_temp``
(or a service name containing digits) is a distinct log from ``root``.
"""
from pathlib import PurePosixPath
import re


# A calendar-looking date, optionally followed by a compact or separated time,
# fractions and numeric zone.  Requiring an actual date-shaped suffix keeps
# service labels such as app_v2, worker_12 and root_temp intact.
_DATE = r'(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])'
_DASHED_DATE = r'(?:19|20)\d{2}[-_](?:0[1-9]|1[0-2])[-_](?:0[1-9]|[12]\d|3[01])'
_COMPACT_TIME = r'(?:[T_. -]?\d{6}(?:\d{1,6}|[.,]\d{1,6})?)?'
_SEPARATED_TIME = r'(?:[T_. -]\d{2}[-_:]\d{2}[-_:]\d{2}(?:[.,]\d{1,6})?)?'
_ZONE = r'(?:[+-]\d{4}|Z)?'
_TIMESTAMP = rf'(?:{_DATE}{_COMPACT_TIME}|{_DASHED_DATE}(?:{_COMPACT_TIME}|{_SEPARATED_TIME})){_ZONE}'
_DATE_SUFFIX = re.compile(rf'[._-]{_TIMESTAMP}(?:[._-]\d+)?$', re.I)
_ROTATION_SUFFIX = re.compile(rf'(?:[._-]\d+|[._-]{_TIMESTAMP}(?:[._-]\d+)?)$', re.I)
_EXTENSION = re.compile(r'\.(log|txt|out|jsonl)(?=$|[._-])', re.I)


def logical_log_name(filename):
    """Return a displayed log family; never mutate the physical source path."""
    name = PurePosixPath(str(filename).replace('\\', '/')).name
    name = re.sub(r'\.gz$', '', name, flags=re.I)
    # Prefer the rightmost supported extension: "app.log.helper.log" remains
    # its own log family instead of being mistaken for an archive suffix.
    extension = next(reversed(list(_EXTENSION.finditer(name))), None)
    if extension:
        suffix = name[extension.end():]
        if suffix and not _ROTATION_SUFFIX.fullmatch(suffix):
            return name
        stem = _DATE_SUFFIX.sub('', name[:extension.start()])
        return stem + '.' + extension[1].lower()
    # Extensionless system logs also commonly use numeric/date rotation.
    if re.match(r'^(?:messages|syslog|stdout|stderr)(?:[._-]|$)', name, re.I):
        return _ROTATION_SUFFIX.sub('', name)
    return _DATE_SUFFIX.sub('', name)


def log_kind(filename):
    """Log type label corresponding to the canonical file family."""
    name = logical_log_name(filename)
    return re.sub(r'\.(?:log|txt|out|jsonl)$', '', name, flags=re.I)
