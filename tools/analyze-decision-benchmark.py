"""Score frozen labels. Repeats measure stability, not independent sample size."""
import collections
import hashlib
import json
import math
import statistics
from pathlib import Path

root = Path('apps/meeting-coagent-demo/verification/startlux-benchmark-20261016')
fixture = json.loads((root / 'fixtures.json').read_text())
cases = {c['id']: c for c in fixture['cases']}

def quantile(values, q):
    return sorted(values)[max(0, math.ceil(len(values) * q) - 1)] if values else None

def score(rows):
    good = [r for r in rows if 'error' not in r]
    expected = lambda r: cases[r['id']].get('expected_effort', cases[r['id']]['expected'])
    correct = [r for r in good if r.get('selected') == expected(r)]
    raw_correct = [r for r in good if r.get('raw_label') == cases[r['id']]['expected']]
    groups = collections.defaultdict(list)
    for r in rows:
        groups[r['id']].append(r)
    changed = [k for k, group in groups.items() if len({(r.get('selected'), r.get('error')) for r in group}) > 1]
    return {
        'requests': len(rows), 'unique_cases': len(groups), 'successes': len(good), 'failures': len(rows) - len(good),
        'selected_correct': len(correct), 'selected_accuracy': len(correct) / len(rows) if rows else None,
        'raw_correct': len(raw_correct), 'raw_accuracy': len(raw_correct) / len(rows) if rows else None,
        'success_latency_ms': {'median': statistics.median([r['ms'] for r in good]) if good else None,
                               'p95': quantile([r['ms'] for r in good], .95), 'max': max([r['ms'] for r in good], default=None)},
        'within_500ms': sum(r['ms'] <= 500 for r in good), 'within_1000ms': sum(r['ms'] <= 1000 for r in good),
        'changed_selected_between_repeats': changed,
    }

summary = {'fixture_sha256': hashlib.sha256((root / 'fixtures.json').read_bytes()).hexdigest(),
           'repetitions': fixture['repetitions'], 'latency_percentile': 'nearest rank; successful requests only, failures reported separately',
           'scope': fixture['scope'], 'models': {}}
for path in sorted(root.glob('*.jsonl')):
    all_rows = [json.loads(line) for line in path.read_text().splitlines()]
    rows = [r for r in all_rows if not r.get('warmup')]
    model = path.stem
    if not rows:
        continue
    result = {'all': score(rows), 'warmup': [r for r in all_rows if r.get('warmup')], 'tasks': {}, 'wrong': []}
    for task in ('end', 'route'):
        subset = [r for r in rows if r['task'] == task]
        s = score(subset)
        if task == 'end':
            s['false_complete'] = sum(cases[r['id']]['expected'] == 'incomplete' and r.get('selected') == 'complete' for r in subset)
            s['false_incomplete'] = sum(cases[r['id']]['expected'] == 'complete' and r.get('selected') == 'incomplete' for r in subset)
            s['raw_false_complete'] = sum(cases[r['id']]['expected'] == 'incomplete' and r.get('raw_label') == 'complete' for r in subset)
            s['raw_false_incomplete'] = sum(cases[r['id']]['expected'] == 'complete' and r.get('raw_label') == 'incomplete' for r in subset)
            s['incomplete_requests'] = sum(cases[r['id']]['expected'] == 'incomplete' for r in subset)
            s['complete_requests'] = sum(cases[r['id']]['expected'] == 'complete' for r in subset)
            s['new_holdout'] = score([r for r in subset if cases[r['id']]['cohort'] == 'new_holdout'])
            s['previously_seen_anchor'] = score([r for r in subset if cases[r['id']]['cohort'] == 'previously_seen_anchor'])
        else:
            s['false_low'] = sum(cases[r['id']]['expected_effort'] == 'high' and r.get('selected') == 'low' for r in subset)
            s['unnecessary_high'] = sum(cases[r['id']]['expected_effort'] == 'low' and r.get('selected') == 'high' for r in subset)
            s['raw_false_low'] = sum(cases[r['id']]['expected_effort'] == 'high' and r.get('raw_label') == 'fact' for r in subset)
            s['raw_unnecessary_high'] = sum(cases[r['id']]['expected_effort'] == 'low' and r.get('raw_label') in ('reasoning', 'uncertain') for r in subset)
            s['raw_effort_accuracy'] = sum('error' not in r and ('low' if r.get('raw_label') == 'fact' else 'high') == cases[r['id']]['expected_effort'] for r in subset) / len(subset) if subset else None
            s['high_requests'] = sum(cases[r['id']]['expected_effort'] == 'high' for r in subset)
            s['low_requests'] = sum(cases[r['id']]['expected_effort'] == 'low' for r in subset)
            pairs = collections.defaultdict(list)
            for r in subset:
                c = cases[r['id']]
                if c.get('pair_id'):
                    pairs[(c['pair_id'], r['repeat'])].append(r)
            s['context_pairs'] = {'trials': len(pairs), 'both_correct': sum(len(g) == 2 and all(r.get('selected') == cases[r['id']]['expected_effort'] for r in g) for g in pairs.values())}
        result['tasks'][task] = s
    for r in rows:
        c = cases[r['id']]
        if r.get('selected') != c.get('expected_effort', c['expected']):
            result['wrong'].append({**c, **r})
    summary['models'][model] = result
(root / 'summary.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2) + '\n')
for name, result in summary['models'].items():
    print(json.dumps({'model': name, 'tasks': result['tasks']}, ensure_ascii=False))
