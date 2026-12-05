/**
 * Drift gate for the public Neural adapter boundary (issue #471, gap INT-010).
 *
 * The Worker route table (NEURAL_ADAPTER_ROUTE_TABLE) and the canonical OpenAPI 3.1
 * contract must describe exactly the same paths and methods. Without this gate a
 * route can be added, removed or change methods while the published contract keeps
 * advertising the old surface, which would make an interoperability claim false.
 *
 * This test proves source/contract parity only. It is not live-origin, provider,
 * or external-protocol evidence.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { NEURAL_ADAPTER_ROUTE_TABLE } from '../../worker.ts';

type OpenApiOperation = Record<string, unknown>;
type OpenApiPathItem = Record<string, unknown>;

const OPENAPI_SPEC_URL = new URL(
  '../../../docs/architecture/openapi/glorifier-neural-adapter.openapi.json',
  import.meta.url,
);

const ADAPTER_PREFIX = '/api/neural';

/** Fixed OpenAPI 3.1 Path Item Object operation fields (not metadata or x-* extensions). */
const OPERATION_KEYS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

const spec = JSON.parse(readFileSync(fileURLToPath(OPENAPI_SPEC_URL), 'utf8')) as {
  openapi?: string;
  info?: { version?: string };
  paths?: Record<string, OpenApiPathItem>;
  servers?: Array<{ url?: string }>;
};

const documentedPaths: string[] = Object.keys(spec.paths ?? {}).sort();

const documentedMethods = (pathItem: OpenApiPathItem): string[] =>
  Object.keys(pathItem)
    .filter((key) => OPERATION_KEYS.has(key))
    .map((key) => key.toUpperCase())
    .sort();

const assertMethodParity = (path: string, pathItem: OpenApiPathItem, methods: readonly string[]): void => {
  const contractMethods = documentedMethods(pathItem);
  // Worker dispatch checks route.methods.includes(request.method), without normalizing the table.
  const workerMethods = [...methods].sort();
  assert.deepEqual(
    contractMethods,
    workerMethods,
    `${path} documents ${contractMethods.join('/') || 'no methods'} but the worker accepts ${workerMethods.join('/') || 'no methods'}`,
  );
};

const adapterPaths: string[] = Object.keys(NEURAL_ADAPTER_ROUTE_TABLE).sort();

test('the canonical adapter contract is a pinned OpenAPI 3.1 document', () => {
  assert.ok(
    typeof spec.openapi === 'string' && spec.openapi.startsWith('3.1.'),
    `expected an OpenAPI 3.1 document, received ${String(spec.openapi)}`,
  );
  assert.ok(
    typeof spec.info?.version === 'string' && spec.info.version.length > 0,
    'the contract must carry an explicit info.version',
  );
  assert.ok(Array.isArray(spec.servers) && spec.servers.length > 0, 'the contract must declare a server');
});

test('every documented path is served by the worker route table', () => {
  assert.ok(documentedPaths.length > 0, 'the contract documents no paths');
  const undocumentedByWorker = documentedPaths.filter((path) => !(path in NEURAL_ADAPTER_ROUTE_TABLE));
  assert.deepEqual(
    undocumentedByWorker,
    [],
    `the contract advertises paths the worker does not serve: ${undocumentedByWorker.join(', ')}`,
  );
});

test('every worker adapter route is documented in the contract', () => {
  const missingFromContract = adapterPaths.filter((path) => !(path in (spec.paths ?? {})));
  assert.deepEqual(
    missingFromContract,
    [],
    `worker routes missing from the published contract: ${missingFromContract.join(', ')}`,
  );
});

test('documented methods match the methods the worker actually accepts', () => {
  for (const path of documentedPaths) {
    const pathItem = spec.paths?.[path] ?? {};
    assertMethodParity(path, pathItem, NEURAL_ADAPTER_ROUTE_TABLE[path]?.methods ?? []);
  }
});

test('the drift gate rejects lowercase worker methods that dispatch would reject', () => {
  assert.throws(
    () => assertMethodParity('/api/neural/example', { post: {} }, ['post']),
    /documents POST but the worker accepts post/,
  );
});

test('the drift gate ignores legal path-item metadata and extensions', () => {
  assertMethodParity(
    '/api/neural/example',
    { get: {}, options: {}, description: 'Example', parameters: [], 'x-route-owner': 'Neural' },
    ['OPTIONS', 'GET'],
  );
});

test('every documented operation is complete', () => {
  for (const path of documentedPaths) {
    const pathItem = spec.paths?.[path] ?? {};
    for (const method of documentedMethods(pathItem)) {
      const operation = pathItem[method.toLowerCase()] as OpenApiOperation | undefined;
      assert.ok(operation, `${method} ${path} is missing its operation object`);
      assert.ok(
        typeof operation.operationId === 'string' && operation.operationId.length > 0,
        `${method} ${path} has no operationId`,
      );
      const responses = operation.responses as Record<string, unknown> | undefined;
      assert.ok(
        responses && Object.keys(responses).length > 0,
        `${method} ${path} declares no responses`,
      );
    }
  }
});

test('operation ids are unique across the contract', () => {
  const seen = new Map<string, string>();
  for (const path of documentedPaths) {
    const pathItem = spec.paths?.[path] ?? {};
    for (const method of documentedMethods(pathItem)) {
      const operation = pathItem[method.toLowerCase()] as OpenApiOperation | undefined;
      const operationId = String(operation?.operationId ?? '');
      if (!operationId) continue;
      const previous = seen.get(operationId);
      assert.equal(
        previous,
        undefined,
        `operationId "${operationId}" is reused by ${method} ${path} and ${String(previous)}`,
      );
      seen.set(operationId, `${method} ${path}`);
    }
  }
});

test('each adapter route maps onto its documented path through the /api/neural prefix', () => {
  for (const path of adapterPaths) {
    const route = NEURAL_ADAPTER_ROUTE_TABLE[path];
    assert.ok(route, `${path} has no route definition`);
    assert.ok(
      route.upstreamPath.startsWith('/'),
      `${path} upstream path must be absolute, received ${route.upstreamPath}`,
    );
    assert.equal(
      `${ADAPTER_PREFIX}${route.upstreamPath}`,
      path,
      `${path} does not match the documented upstream path ${route.upstreamPath}`,
    );
    assert.ok(route.methods.length > 0, `${path} declares no accepted methods`);
    assert.equal(
      new Set(route.methods.map((method) => method.toUpperCase())).size,
      route.methods.length,
      `${path} declares a duplicate method`,
    );
  }
});
