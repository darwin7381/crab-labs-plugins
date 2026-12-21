"""Parse a single-process /usr/bin/footprint report. Normalize its binary units to MiB."""
import re

SIZE = re.compile(r'(?<![\w.])(\d[\d,]*(?:\.\d+)?)\s*([KMGT](?:i?B)?|bytes?|B)\b', re.I)
FOOTPRINT = re.compile(r'^\s*(?:(?:physical|phys|total|process)[ _]+)?footprint\s*[:=]\s*', re.I)
LABELS = {
    'IOAccelerator': r'IOAccelerator',
    'WebKit_Malloc': r'WebKit[ _]+Malloc',
    'Malloc_Small': r'Malloc[ _]+Small',
}
FIELDS = ('total', *LABELS, 'RSS', 'mi_commit', 'mi_peak_commit')


def mib(match):
    number, unit = match.groups()
    return float(number.replace(',', '')) * 1024 ** ('BKMGT'.index(unit[0].upper()) - 2)


def parse(report):
    values = {}
    for line in report.splitlines():
        # Prefer explicit process footprint to the fallback table total. Never use the peak.
        title = FOOTPRINT.match(line)
        if title:
            size = SIZE.match(line, title.end())
            if size:
                values['total'] = mib(size)
            continue
        for key, label in [('total', 'TOTAL'), *LABELS.items()]:
            if key in values:
                continue
            # Category may come before or after the size columns. In the category
            # breakdown the first size is Dirty. Do not add Clean or Reclaimable.
            row = re.search(r'(?<!\w)' + label + r'(?!\w)', line, re.I)
            if not row:
                continue
            before, after = line[:row.start()].strip(' \t|'), line[row.end():].strip(' \t:|')
            if after and not re.match(r'[\d-]', after):
                continue  # e.g. WebKit Malloc (reserved), MALLOC_SMALL metadata
            cells = before if SIZE.search(before) else after
            size = SIZE.search(cells)
            if re.match(r'^0(?:\s{2,}|$)', cells) and (not size or size.start() > 0):
                values[key] = 0.0
            elif size:
                values[key] = mib(size)
    return values
