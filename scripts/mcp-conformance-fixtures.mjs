// Test-only reference fixtures for the official MCP conformance suite.
//
// The pinned runner (modelcontextprotocol/conformance) calls named sample
// tools, resources, prompts and a completion target such as
// `test_simple_text` and `test://static-text`. GLORIFIER's public catalog is
// read-only GitHub tooling and does not, and should not, publish them.
//
// This module is loaded only by the loopback harness when
// MCP_LOCAL_CONFORMANCE_PROFILE=fixtures. It runs through the real
// githubMcpRoute (headers, envelope, routing, SSE progress and error
// mapping) without changing what the deployed Worker serves: src/worker.ts
// never passes fixtures. Nothing here calls the network, reads files or
// echoes caller data beyond the arguments the suite defines.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mcpPublicMedia } from '../src/lib/github-mcp.ts';

const noArguments = { type: 'object', properties: {}, additionalProperties: false };
const tool = (name, description, call) => ({
  definition: { name, description, inputSchema: noArguments },
  call,
});

const EMBEDDED_TEXT = 'This is an embedded resource content.';
const STATIC_TEXT = 'This is the content of the static text resource.';
const PROMPT_RESOURCE_TEXT = 'Embedded resource content for testing.';
const TEMPLATE_PATTERN = /^test:\/\/template\/([A-Za-z0-9_-]{1,64})\/data$/;
const PROMPT_ARGUMENT_LIMIT = 256;

const stringArgument = (args, name) => {
  const value = args[name];
  return typeof value === 'string' && value.length <= PROMPT_ARGUMENT_LIMIT ? value : null;
};
const onlyKeys = (args, allowed) => Object.keys(args).every(key => allowed.includes(key));
const isRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// ─── Multi-round (SEP-2322) fixtures ────────────────────────────────────────
// requestState is HMAC-SHA256 signed with a key that lives only in this
// process, bound to the tool, the round and a five-minute expiry. Clients see
// it as opaque; a changed byte fails verification and the call is rejected.
const STATE_KEY = randomBytes(32);
const STATE_TTL_MS = 5 * 60_000;
const MAX_STATE_LENGTH = 1024;
const base64url = buffer => Buffer.from(buffer).toString('base64url');
const stateMac = payload => createHmac('sha256', STATE_KEY).update(payload).digest();
export const issueRequestState = (owner, round, now = Date.now()) => {
  const payload = base64url(JSON.stringify({ owner, round, exp: now + STATE_TTL_MS }));
  return `${payload}.${base64url(stateMac(payload))}`;
};
// Returns the verified round, or null for any state that is malformed,
// tampered, expired or issued for another tool.
export const verifyRequestState = (state, owner, now = Date.now()) => {
  if (typeof state !== 'string' || state.length > MAX_STATE_LENGTH) return null;
  const parts = state.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;
  const given = Buffer.from(parts[1], 'base64url');
  const expected = stateMac(parts[0]);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(claims) || claims.owner !== owner || !Number.isInteger(claims.round) ||
      typeof claims.exp !== 'number' || claims.exp < now) return null;
  return claims.round;
};

const INPUT_TEXT_LIMIT = 256;
const elicitation = (message, field) => ({
  method: 'elicitation/create',
  params: {
    message,
    requestedSchema: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field] },
  },
});
const sampling = (text, maxTokens) => ({
  method: 'sampling/createMessage',
  params: { messages: [{ role: 'user', content: { type: 'text', text } }], maxTokens },
});
const listRoots = () => ({ method: 'roots/list', params: {} });
const supportsMethod = (capabilities, method) => ({
  'elicitation/create': isRecord(capabilities.elicitation),
  'sampling/createMessage': isRecord(capabilities.sampling),
  'roots/list': isRecord(capabilities.roots),
})[method] === true;

// Each reader returns the accepted value, 'declined', 'missing' (key absent,
// so the server asks again) or 'invalid' (present but malformed).
const readElicitation = (responses, key, field) => {
  if (!Object.hasOwn(responses, key)) return 'missing';
  const response = responses[key];
  if (!isRecord(response)) return 'invalid';
  if (response.action === 'decline' || response.action === 'cancel') return 'declined';
  const value = isRecord(response.content) ? response.content[field] : undefined;
  if (response.action !== 'accept' || typeof value !== 'string' || value.length > INPUT_TEXT_LIMIT) return 'invalid';
  return { value };
};
const readSampling = (responses, key) => {
  if (!Object.hasOwn(responses, key)) return 'missing';
  const response = responses[key];
  const content = isRecord(response) ? response.content : undefined;
  if (!isRecord(content) || content.type !== 'text' || typeof content.text !== 'string' ||
      content.text.length > INPUT_TEXT_LIMIT) return 'invalid';
  return { value: content.text };
};
const readRoots = (responses, key) => {
  if (!Object.hasOwn(responses, key)) return 'missing';
  const roots = isRecord(responses[key]) ? responses[key].roots : undefined;
  if (!Array.isArray(roots) || roots.length > 16 ||
      !roots.every(root => isRecord(root) && typeof root.uri === 'string' && root.uri.length <= INPUT_TEXT_LIMIT)) {
    return 'invalid';
  }
  return { value: roots.map(root => root.uri) };
};
const text = value => [{ type: 'text', text: value }];
const invalid = key => ({ invalidParams: `Invalid input response for ${key}.` });
const tamperedState = { invalidParams: 'Request state failed integrity verification.' };
const ask = (inputRequests, requestState) => ({
  inputRequired: { inputRequests, ...(requestState === undefined ? {} : { requestState }) },
});

// One request, no state: ask until the client answers, then complete.
const singleInputTool = (name, description, key, request, read, complete) => tool(name, description,
  async ({ inputResponses = {} }) => {
    const answer = read(inputResponses, key);
    if (answer === 'missing') return ask({ [key]: request() });
    if (answer === 'invalid') return invalid(key);
    if (answer === 'declined') return text('No input was provided.');
    return text(complete(answer.value));
  });

// Requests issued in order; each round's state is signed for that round.
const statefulTool = (name, description, steps, complete) => tool(name, description,
  async ({ inputResponses = {}, requestState }) => {
    const round = requestState === undefined ? 0 : verifyRequestState(requestState, name);
    if (round === null || round >= steps.length) return tamperedState;
    const answers = {};
    for (const [key, request, read] of steps[round]) {
      const answer = read(inputResponses, key);
      if (answer === 'missing') {
        return ask(Object.fromEntries(steps[round].map(([k, r]) => [k, r()])), issueRequestState(name, round));
      }
      if (answer === 'invalid') return invalid(key);
      // A declined or cancelled request ends the call normally, as singleInputTool does.
      if (answer === 'declined') return text('No input was provided.');
      answers[key] = answer.value;
    }
    // Round 0 is the initial ask, which the client has not answered yet.
    if (requestState === undefined) {
      return ask(Object.fromEntries(steps[0].map(([k, r]) => [k, r()])), issueRequestState(name, 0));
    }
    if (round + 1 < steps.length) {
      return ask(Object.fromEntries(steps[round + 1].map(([k, r]) => [k, r()])), issueRequestState(name, round + 1));
    }
    return text(complete(answers));
  });

const userName = ['user_name', () => elicitation('What is your name?', 'name'), (r, k) => readElicitation(r, k, 'name')];
// An accepted confirmation with any object content; the suite answers { ok: true }.
const confirmation = ['confirmation', () => elicitation('Confirm to continue.', 'ok'), (r, k) => {
  if (!Object.hasOwn(r, k)) return 'missing';
  const response = r[k];
  if (isRecord(response) && (response.action === 'decline' || response.action === 'cancel')) return 'declined';
  return isRecord(response) && response.action === 'accept' && isRecord(response.content)
    ? { value: 'confirmed' } : 'invalid';
}];
const multiRoundFixtures = [
  singleInputTool('test_input_required_result_elicitation', 'Reference fixture: asks for a name by elicitation.',
    'user_name', () => elicitation('What is your name?', 'name'), (r, k) => readElicitation(r, k, 'name'),
    name => `Hello, ${name}!`),
  singleInputTool('test_input_required_result_sampling', 'Reference fixture: asks the client to sample.',
    'capital_question', () => sampling('What is the capital of France?', 100), readSampling,
    answer => `Sampling response: ${answer}`),
  singleInputTool('test_input_required_result_list_roots', 'Reference fixture: asks the client for its roots.',
    'client_roots', listRoots, readRoots, roots => `Client roots: ${roots.join(', ')}`),
  statefulTool('test_input_required_result_request_state', 'Reference fixture: round-trips signed request state.',
    [[confirmation]], () => 'state-ok: the signed request state was verified.'),
  statefulTool('test_input_required_result_multiple_inputs', 'Reference fixture: asks for three inputs at once.',
    [[userName,
      ['greeting', () => sampling('Generate a greeting', 50), readSampling],
      ['client_roots', listRoots, readRoots]]],
    answers => `Hello, ${answers.user_name}! ${answers.greeting} Roots: ${answers.client_roots.join(', ')}`),
  statefulTool('test_input_required_result_multi_round', 'Reference fixture: asks in two rounds.',
    [[['step1', () => elicitation('Step 1: what is your name?', 'name'), (r, k) => readElicitation(r, k, 'name')]],
      [['step2', () => elicitation('Step 2: what is your favorite color?', 'color'), (r, k) => readElicitation(r, k, 'color')]]],
    answers => `Completed both rounds. Favorite color: ${answers.step2}.`),
  statefulTool('test_input_required_result_tampered_state', 'Reference fixture: rejects altered request state.',
    [[confirmation]], () => 'State verified.'),
  tool('test_input_required_result_capabilities', 'Reference fixture: asks only through declared client capabilities.',
    async ({ clientCapabilities }) => {
      const candidates = {
        user_name: elicitation('What is your name?', 'name'),
        greeting: sampling('Generate a greeting', 50),
        client_roots: listRoots(),
      };
      const allowed = Object.entries(candidates).filter(([, request]) => supportsMethod(clientCapabilities, request.method));
      if (allowed.length === 0) return { missingCapabilities: { sampling: {} } };
      return ask(Object.fromEntries(allowed));
    }),
  // server-stateless diagnostics.
  tool('test_missing_capability', 'Diagnostic fixture: requires the sampling client capability.',
    async ({ clientCapabilities }) => supportsMethod(clientCapabilities, 'sampling/createMessage')
      ? text('Sampling capability declared.')
      : { missingCapabilities: { sampling: {} } }),
  tool('test_streaming_elicitation', 'Diagnostic fixture: asks by elicitation inside the response, never by a separate request.',
    async ({ clientCapabilities, inputResponses = {} }) => {
      if (!supportsMethod(clientCapabilities, 'elicitation/create')) return { missingCapabilities: { elicitation: {} } };
      const answer = readElicitation(inputResponses, 'user_name', 'name');
      if (answer === 'missing') return ask({ user_name: elicitation('What is your name?', 'name') });
      if (answer === 'invalid') return invalid('user_name');
      return text(answer === 'declined' ? 'No input was provided.' : `Hello, ${answer.value}!`);
    }),
  tool('test_logging_tool', 'Diagnostic fixture: completes without log messages unless a log level is requested.',
    async () => text('Logging fixture completed. No log level was requested, so no log messages were sent.')),
];

export const conformanceFixtures = Object.freeze({
  tools: [
    tool('test_simple_text', 'Reference fixture: one text block.', async () => [
      { type: 'text', text: 'This is a simple text response for testing.' },
    ]),
    tool('test_image_content', 'Reference fixture: one PNG image block.', async () => [
      mcpPublicMedia.image(),
    ]),
    tool('test_audio_content', 'Reference fixture: one WAV audio block.', async () => [
      mcpPublicMedia.audio(),
    ]),
    tool('test_embedded_resource', 'Reference fixture: one embedded text resource.', async () => [
      { type: 'resource', resource: { uri: 'test://embedded-resource', mimeType: 'text/plain', text: EMBEDDED_TEXT } },
    ]),
    tool('test_multiple_content_types', 'Reference fixture: text, image and resource blocks.', async () => [
      { type: 'text', text: 'Multiple content types test:' },
      mcpPublicMedia.image(),
      { type: 'resource', resource: {
        uri: 'test://mixed-content-resource',
        mimeType: 'application/json',
        text: JSON.stringify({ test: 'data', value: 123 }),
      } },
    ]),
    tool('test_error_handling', 'Reference fixture: always returns a tool execution error.', async () => {
      throw new Error('This tool intentionally returns an error for testing');
    }),
    // The route emits progress 0, 1 and 2 around every call when the client
    // supplies a progress token and accepts an event stream.
    tool('test_tool_with_progress', 'Reference fixture: reports progress through the route.', async () => [
      { type: 'text', text: 'Progress fixture completed.' },
    ]),
    ...multiRoundFixtures,
  ],
  resources: [
    {
      resource: { uri: 'test://static-text', name: 'Static text fixture', mimeType: 'text/plain' },
      contents: () => ({ uri: 'test://static-text', mimeType: 'text/plain', text: STATIC_TEXT }),
    },
    {
      resource: { uri: 'test://static-binary', name: 'Static binary fixture', mimeType: 'image/png' },
      contents: () => ({ uri: 'test://static-binary', mimeType: 'image/png', blob: mcpPublicMedia.pngBase64 }),
    },
  ],
  resourceTemplates: [
    {
      template: {
        uriTemplate: 'test://template/{id}/data',
        name: 'Template fixture',
        description: 'Reference fixture resolved from a bounded id.',
        mimeType: 'application/json',
      },
      read: (uri) => {
        const match = TEMPLATE_PATTERN.exec(uri);
        if (!match) return null;
        const id = match[1];
        return { uri, mimeType: 'application/json', text: JSON.stringify({ id, templateTest: true, data: `Data for ID: ${id}` }) };
      },
    },
  ],
  prompts: [
    {
      prompt: { name: 'test_simple_prompt', description: 'Reference fixture prompt without arguments.' },
      get: (args) => Object.keys(args).length === 0
        ? [{ role: 'user', content: { type: 'text', text: 'This is a simple prompt for testing.' } }]
        : null,
    },
    {
      prompt: {
        name: 'test_prompt_with_arguments',
        description: 'Reference fixture prompt with two arguments.',
        arguments: [
          { name: 'arg1', description: 'First test argument', required: true },
          { name: 'arg2', description: 'Second test argument', required: true },
        ],
      },
      get: (args) => {
        const arg1 = stringArgument(args, 'arg1');
        const arg2 = stringArgument(args, 'arg2');
        if (arg1 === null || arg2 === null || !onlyKeys(args, ['arg1', 'arg2'])) return null;
        return [{ role: 'user', content: { type: 'text', text: `Prompt with arguments: arg1='${arg1}', arg2='${arg2}'` } }];
      },
    },
    {
      prompt: {
        name: 'test_prompt_with_embedded_resource',
        description: 'Reference fixture prompt with an embedded resource.',
        arguments: [{ name: 'resourceUri', description: 'URI of the resource to embed', required: true }],
      },
      get: (args) => {
        const resourceUri = stringArgument(args, 'resourceUri');
        // Only the suite's own test:// scheme is echoed back.
        if (resourceUri === null || !resourceUri.startsWith('test://') || !onlyKeys(args, ['resourceUri'])) return null;
        return [
          { role: 'user', content: { type: 'resource', resource: { uri: resourceUri, mimeType: 'text/plain', text: PROMPT_RESOURCE_TEXT } } },
          { role: 'user', content: { type: 'text', text: 'Please process the embedded resource above.' } },
        ];
      },
    },
    {
      prompt: { name: 'test_input_required_result_prompt', description: 'Reference fixture prompt that asks for context first.' },
      get: (args, { inputResponses = {} } = {}) => {
        if (Object.keys(args).length !== 0) return null;
        const answer = readElicitation(inputResponses, 'user_context', 'context');
        if (answer === 'missing') {
          return ask({ user_context: elicitation('What context should the prompt use?', 'context') });
        }
        if (answer === 'invalid') return invalid('user_context');
        const context = answer === 'declined' ? 'no context' : answer.value;
        return [{ role: 'user', content: { type: 'text', text: `Prompt prepared with ${context}.` } }];
      },
    },
    {
      prompt: { name: 'test_prompt_with_image', description: 'Reference fixture prompt with an image.' },
      get: (args) => Object.keys(args).length === 0
        ? [
            { role: 'user', content: mcpPublicMedia.image() },
            { role: 'user', content: { type: 'text', text: 'Please analyze the image above.' } },
          ]
        : null,
    },
  ],
  complete: (ref, argument) => {
    if (ref.type !== 'ref/prompt' || ref.name !== 'test_prompt_with_arguments') return null;
    if (argument.name !== 'arg1' && argument.name !== 'arg2') return null;
    return ['paris', 'park', 'party'].filter(value => value.startsWith(argument.value.toLowerCase()));
  },
});
