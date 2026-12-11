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
