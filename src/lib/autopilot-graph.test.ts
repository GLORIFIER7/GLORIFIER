import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  normalizeAutopilotGraph,
  getReadyAutopilotGraphWave,
  type AutopilotGraphNode,
  type AutopilotGraphNodeStatus,
} from './autopilot-graph.ts';

const node = (id: string, dependsOn?: string[], effect: 'read-only' | 'reversible' = 'read-only'): AutopilotGraphNode => ({
  id,
  capability: 'github.get_repository',
  objective: `Execute ${id}`,
  effect,
  ...(dependsOn === undefined ? {} : { dependsOn }),
} as AutopilotGraphNode);

test('normalizes a graph into a stable topological order', () => {
  const graph = normalizeAutopilotGraph([
    node('publish', ['verify']),
    node('inspect-a'),
    node('inspect-b'),
    node('verify', ['inspect-a', 'inspect-b']),
  ]);

  assert.deepEqual(graph.map((step) => step.id), ['inspect-a', 'inspect-b', 'verify', 'publish']);
  assert.deepEqual(graph.find((step) => step.id === 'publish')?.dependsOn, ['verify']);
});

test('preserves legacy plan order when no explicit dependencies were supplied', () => {
  const graph = normalizeAutopilotGraph([node('first'), node('second'), node('third')]);

  assert.deepEqual(graph.map((step) => step.dependsOn), [[], ['first'], ['second']]);
});

test('null dependencies cannot turn a legacy sequence into parallel roots', () => {
  const malformed = JSON.parse('[{"id":"inspect","effect":"read-only"},{"id":"verify","effect":"read-only","dependsOn":null}]');
  assert.throws(() => getReadyAutopilotGraphWave(malformed, new Map()), /invalid dependency list/);
  const legacy = [node('inspect'), { ...node('verify'), dependsOn: undefined }];
  assert.deepEqual(getReadyAutopilotGraphWave(legacy, new Map()).map(step => step.id), ['inspect']);
});

test('rejects missing, duplicate, and self-referential dependencies', () => {
  assert.throws(() => normalizeAutopilotGraph([node('first', ['missing'])]), /unknown dependency/);
  assert.throws(() => normalizeAutopilotGraph([node('first', ['first'])]), /cannot depend on itself/);
  assert.throws(() => normalizeAutopilotGraph([node('first'), node('second', ['first', 'first'])]), /duplicate dependency/);
});

test('rejects cyclic graphs and plans that exceed the bounded node limit', () => {
  assert.throws(() => normalizeAutopilotGraph([
    node('first', ['second']),
    node('second', ['first']),
  ]), /contains a dependency cycle/);
  assert.throws(() => normalizeAutopilotGraph(
    Array.from({ length: 7 }, (_, index) => node(`step-${index}`)),
  ), /between 1 and 6 nodes/);
});

test('readiness wave selects only independent read-only nodes after dependencies complete', () => {
  const graph = normalizeAutopilotGraph([
    node('verify', ['inspect-a', 'inspect-b']),
    node('inspect-a'),
    node('inspect-b'),
    node('publish', ['verify'], 'reversible'),
  ]);
  const statuses = new Map([
    ['inspect-a', 'completed' as const],
    ['inspect-b', 'completed' as const],
    ['verify', 'pending' as const],
    ['publish', 'pending' as const],
  ]);

  assert.deepEqual(getReadyAutopilotGraphWave(graph, statuses, 2).map((step) => step.id), ['verify']);
});

test('parallel waves never group repository writes and respect concurrency bounds', () => {
  const graph = normalizeAutopilotGraph([
    node('inspect-a'),
    node('inspect-b'),
    node('inspect-c'),
    node('write-a', [], 'reversible'),
    node('write-b', [], 'reversible'),
  ]);
  const allPending = new Map(graph.map((step) => [step.id, 'pending' as const]));

  assert.deepEqual(getReadyAutopilotGraphWave(graph, allPending, 2).map((step) => step.id), ['inspect-a', 'inspect-b']);

  const writeOnly = new Map(graph.map((step) => [step.id, step.effect === 'reversible' ? 'pending' as const : 'completed' as const]));
  assert.deepEqual(getReadyAutopilotGraphWave(graph, writeOnly, 2).map((step) => step.id), ['write-a']);
});

test('failed or uncertain dependencies never release downstream nodes', () => {
  const graph = normalizeAutopilotGraph([
    node('inspect'),
    node('mutate', ['inspect'], 'reversible'),
  ]);

  for (const status of ['failed', 'blocked', 'reconciliation-required', 'running'] as const) {
    const states = new Map([
      ['inspect', status],
      ['mutate', 'pending' as const],
    ]);
    assert.deepEqual(getReadyAutopilotGraphWave(graph, states, 2), []);
  }
});


test('legacy sequential missions above six steps remain normalizable and schedulable', () => {
  const legacy = Array.from({ length: 7 }, (_, index) => node(`legacy-${index + 1}`));
  const graph = normalizeAutopilotGraph(legacy, 30);

  assert.equal(graph.length, 7);
  assert.deepEqual(graph.map((step) => step.dependsOn), [
    [],
    ['legacy-1'],
    ['legacy-2'],
    ['legacy-3'],
    ['legacy-4'],
    ['legacy-5'],
    ['legacy-6'],
  ]);

  const statuses = new Map(graph.map((step, index) => [
    step.id,
    index === 6 ? 'pending' as const : 'completed' as const,
  ]));
  assert.deepEqual(getReadyAutopilotGraphWave(graph, statuses, 2, 30).map((step) => step.id), ['legacy-7']);
});

test('a running mutation prevents another mutation from entering the same execution wave', () => {
  const graph = normalizeAutopilotGraph([
    node('write-a', [], 'reversible'),
    node('write-b', [], 'reversible'),
  ]);
  const statuses = new Map([
    ['write-a', 'running' as const],
    ['write-b', 'pending' as const],
  ]);

  assert.deepEqual(getReadyAutopilotGraphWave(graph, statuses, 2), []);
});


test('read-only concurrency bounds include nodes already running in a prior wave', () => {
  const graph = normalizeAutopilotGraph([
    node('inspect-a', [], 'read-only'),
    node('inspect-b', [], 'read-only'),
    node('inspect-c', [], 'read-only'),
  ]);
  const twoRunning = new Map([
    ['inspect-a', 'running' as const],
    ['inspect-b', 'running' as const],
    ['inspect-c', 'pending' as const],
  ]);
  assert.deepEqual(getReadyAutopilotGraphWave(graph, twoRunning, 2), []);

  const oneRunning = new Map([
    ['inspect-a', 'running' as const],
    ['inspect-b', 'pending' as const],
    ['inspect-c', 'pending' as const],
  ]);
  assert.deepEqual(getReadyAutopilotGraphWave(graph, oneRunning, 2).map((step) => step.id), ['inspect-b']);
});


test('mutating work waits until an in-flight read-only wave has drained', () => {
  const graph = normalizeAutopilotGraph([
    node('inspect-a', [], 'read-only'),
    node('write-a', [], 'reversible'),
  ]);
  const statuses = new Map([
    ['inspect-a', 'running' as const],
    ['write-a', 'pending' as const],
  ]);

  assert.deepEqual(getReadyAutopilotGraphWave(graph, statuses, 2), []);
});

test('bounded wave model checks partial claims, join barriers and exclusive effects', () => {
  let checked = 0;
  const effects = ['read-only', 'reversible', 'irreversible', undefined] as const;
  for (const limit of [1, 2]) for (const side of effects) for (const join of effects) {
    const graph: AutopilotGraphNode[] = [
      { id: 'join', dependsOn: ['a', 'b'], effect: join },
      node('a', []), node('b', []), { id: 'side', dependsOn: [], effect: side },
    ];
    const seen = new Set<string>();

    // Explore all legal single claims and settlements independently of scheduler order.
    // For each status vector the first trace reaching it suffices to replay a failure.
    function visit(state: Map<string, AutopilotGraphNodeStatus>, trace: string[]) {
      const key = [...state.values()].join(',');
      if (seen.has(key)) return;
      seen.add(key);
      const replay = `limit=${limit}, side=${side}, join=${join}, trace=${trace.join(' ')}`;
      const running = graph.filter(step => state.get(step.id) === 'running');
      const ready = graph.filter(step => state.get(step.id) === 'pending' &&
        (step.id !== 'join' || (state.get('a') === 'completed' && state.get('b') === 'completed')));
      const legal = ready.filter(step => running.length === 0 || (running.length < limit &&
        step.effect === 'read-only' && running.every(task => task.effect === 'read-only')));

      const wave = getReadyAutopilotGraphWave(graph, state, limit);
      const ids = new Set(wave.map(step => step.id));
      assert.equal(ids.size, wave.length, replay);
      assert.ok(wave.every(step => legal.some(task => task.id === step.id && task.effect === step.effect)), replay);
      assert.ok(running.length + wave.length <= limit, replay);
      if (wave.length > 1) assert.ok(wave.every(step => step.effect === 'read-only'), replay);
      // Do not starve ready reads when a slot is free, except when a ready
      // mutation has priority and must wait for the existing reads to drain.
      // In this fixed graph the ready order is the input order: join, a, b, side.
      const mustProgress = ready.length > 0 && (running.length === 0 ||
        (running.length < limit && running.every(task => task.effect === 'read-only') &&
          ready[0].effect === 'read-only'));
      if (mustProgress) assert.ok(wave.length > 0, replay);
      if (running.length > 0 && ready[0]?.effect !== 'read-only') assert.equal(wave.length, 0, replay);

      for (const { id } of legal) visit(new Map(state).set(id, 'running'), [...trace, `start(${id})`]);
      for (const { id } of running) {
        for (const result of ['completed', 'blocked', 'failed', 'reconciliation-required'] as const) {
          visit(new Map(state).set(id, result), [...trace, `${result}(${id})`]);
        }
      }
    }
    visit(new Map(graph.map(step => [step.id, 'pending' as const])), []);
    checked += seen.size;
  }
  assert.equal(checked, 7_449, 'all reachable configurations of the four-node model');
});
