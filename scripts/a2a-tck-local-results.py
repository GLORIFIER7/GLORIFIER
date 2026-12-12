"""Compare a local diagnostic A2A TCK run with its expected failures.

The pinned upstream TCK still has fixture defects that fail correct agents
(reused message IDs with different content, and no error binding for
CORE-MULTI-002a). Those five requirements are expected to fail until
upstream fixes land. Any other failure, or one of these starting to pass,
fails this check so the list stays exact.
"""
import json
import sys
import xml.etree.ElementTree as ET

PINNED_KNOWN_FAILURES = {
    'CORE-EXECUTION-MODE-001', 'CORE-EXECUTION-MODE-002',
    'CORE-MULTI-001a', 'CORE-MULTI-002a', 'CORE-MULTI-003',
}


def failed_requirements(compatibility):
    data = json.load(open(compatibility, encoding='utf-8'))
    per = data['per_requirement']
    items = per.items() if isinstance(per, dict) else ((r.get('id'), r) for r in per)
    return {rid for rid, r in items if r.get('status') == 'FAIL' and r.get('level') == 'MUST'}


def failed_cases(junit):
    root = ET.parse(junit).getroot()
    return sum(int(s.get('failures', 0)) + int(s.get('errors', 0)) for s in root.iter('testsuite'))


def main(mode, compatibility, junit):
    expected = PINNED_KNOWN_FAILURES if mode == 'pinned' else set()
    actual = failed_requirements(compatibility)
    summary = json.load(open(compatibility, encoding='utf-8'))['summary']
    print(f"{mode}: automated {summary['overall_compatibility']}, MUST {summary['must_compatibility']}; "
          f"failed MUST requirements: {sorted(actual) or 'none'}")
    if actual != expected:
        print(f"Expected failed MUST requirements {sorted(expected) or 'none'}", file=sys.stderr)
        return 1
    if mode == 'patched' and failed_cases(junit):
        print('Patched diagnostic run must have no failing test cases.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    if len(sys.argv) != 4 or sys.argv[1] not in ('pinned', 'patched'):
        raise SystemExit('usage: a2a-tck-local-results.py pinned|patched compatibility.json junitreport.xml')
    raise SystemExit(main(*sys.argv[1:]))
