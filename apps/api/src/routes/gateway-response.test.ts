/**
 * @created 2026-09-06
 * @description 验证网关转换上游响应后使用与正文一致的媒体类型。
 * @author yunhungo
 */
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gatewayRoutes } from './gateway';
import { usageDetailRoutes } from './usage-details';
import { recordUsage } from '../services/usage';
import { sealDeepSeekFile } from '../providers/deepseek-files';
import { setRuntimeSecretsForTests } from '../runtime-secrets';

const fixture = vi.hoisted(() => ({
  middleware: true,
  headerName: 'content-type',
  contentType: 'text/event-stream; charset=utf-8',
  failure: false,
  stream: false,
  provider: 'openai',
  keyId: 'fixture-key',
  persistUsage: false,
  body: { id: 'fixture-response', choices: [{ message: { content: 'ok' } }] },
}));
const { usageQuery } = vi.hoisted(() => ({ usageQuery: vi.fn() }));

vi.mock('../db/client', () => ({
  getPool: () => ({
    query: usageQuery,
    connect: async () => ({ query: usageQuery, release: vi.fn() }),
  }),
}));
vi.mock('../lib/admin-auth', () => ({ requireAdmin: async () => undefined }));

vi.mock('@langfuse/tracing', () => ({
  propagateAttributes: (_attributes: unknown, run: () => unknown) => run(),
  startObservation: () => ({ update: vi.fn(), end: vi.fn() }),
}));
vi.mock('../services/usage', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/usage')>();
  return {
    ...real,
    beginUsage: vi.fn(),
    updateUsageCallStatus: vi.fn().mockResolvedValue(undefined),
    recordUsage: vi.fn(async (input: Parameters<typeof real.recordUsage>[0]) =>
      fixture.persistUsage ? real.recordUsage(input) : { costUsd: 0 },
    ),
  };
});
vi.mock('../services/virtual-keys', () => {
  const requireTestKey = async (request: object) => {
    Object.assign(request, {
      routerKey: {
        id: fixture.keyId,
        name: 'Synthetic fixture',
        providerConnectionId: 'fixture-provider',
        middlewareCode: fixture.middleware ? 'fixture middleware' : '',
      },
    });
  };
  return { requireVirtualApiKey: requireTestKey, requireMessagesApiKey: requireTestKey };
});
vi.mock('../services/providers', () => ({
  getProviderRuntime: async () => ({
    id: 'fixture-provider',
    name: 'Fixture',
    provider: fixture.provider,
    authType: 'api_key',
    apiMode: 'chat.completions',
    baseUrl: 'https://example.invalid/v1',
    defaultModel: 'fixture-model',
    authorization: 'Bearer fixture',
    apiKey: 'fixture-upstream-key',
    headers: {},
  }),
}));
vi.mock('../services/key-middleware', () => ({
  createKeyMiddlewareSession: async () => ({
    onRequest: async (input: unknown) => input,
    onResponse: async (input: unknown) => input,
    dispose: async () => {},
  }),
}));
vi.mock('../providers/pi-ai', () => ({
  preparePiRequest: () => ({
    model: { id: 'fixture-model' },
    clientWantsStream: fixture.stream,
    includeUsageInStream: false,
    capture: {
      response: {
        status: fixture.failure ? 429 : 200,
        headers: { [fixture.headerName]: fixture.contentType, 'x-fixture': 'preserved' },
      },
    },
    events: (async function* () {
      yield fixture.failure
        ? { type: 'error', reason: 'error', error: { usage: {} } }
        : { type: 'done', message: { usage: {} } };
    })(),
  }),
  tokenUsageFromPi: () => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
  piReportedCost: () => undefined,
  piErrorMessage: () => 'Synthetic upstream failure',
}));
vi.mock('../providers/pi-openai', () => ({
  finalOpenAiResponse: () => fixture.body,
  PiOpenAiStreamSerializer: class {
    feed() {
      return [new TextEncoder().encode('data: [DONE]\n\n')];
    }
  },
}));

let app: ReturnType<typeof Fastify>;
beforeEach(async () => {
  setRuntimeSecretsForTests({
    ENCRYPTION_KEY: 'gateway-test-encryption-secret',
    JWT_SECRET: 'gateway-test-jwt-secret',
  });
  Object.assign(fixture, {
    middleware: true,
    headerName: 'content-type',
    contentType: 'text/event-stream; charset=utf-8',
    failure: false,
    stream: false,
    provider: 'openai',
    keyId: 'fixture-key',
    persistUsage: false,
  });
  usageQuery.mockReset().mockResolvedValue({ rows: [], rowCount: 0 });
  app = Fastify();
  await app.register(gatewayRoutes);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await app.close();
  setRuntimeSecretsForTests();
});

describe.each(['/v1/chat/completions', '/v1/responses'])('%s response media type', (url) => {
  it.each([
    { middleware: true, headerName: 'content-type', contentType: 'text/event-stream' },
    { middleware: true, headerName: 'Content-Type', contentType: 'text/event-stream' },
    { middleware: false, headerName: 'content-type', contentType: 'text/event-stream' },
    { middleware: true, headerName: 'content-type', contentType: 'application/json' },
  ])(
    'sends aggregated JSON with $middleware middleware and $headerName: $contentType',
    async (scenario) => {
      Object.assign(fixture, scenario);
      const response = await app.inject({
        method: 'POST',
        url,
        payload: { model: 'fixture-model', stream: false },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.json()).toEqual(fixture.body);
      if (fixture.middleware) expect(response.headers['x-fixture']).toBe('preserved');
    },
  );

  it('preserves upstream error status and serializes its JSON error body', async () => {
    fixture.failure = true;
    const response = await app.inject({
      method: 'POST',
      url,
      payload: { model: 'fixture-model', stream: false },
    });
    expect(response.statusCode).toBe(429);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toMatchObject({ error: { code: 'upstream_error' } });
  });

  it('retains event-stream headers for an explicitly streaming client', async () => {
    fixture.stream = true;
    const response = await app.inject({
      method: 'POST',
      url,
      payload: { model: 'fixture-model', stream: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toBe('data: [DONE]\n\n');
  });
});

describe('/v1/messages', () => {
  it.each([
    { repetitions: 1, clipped: false },
    { repetitions: 36, clipped: true },
  ])(
    'saves late search results in long DeepSeek streams (clipped thinking: $clipped)',
    async ({ repetitions, clipped }) => {
      fixture.provider = 'deepseek';
      fixture.middleware = false;
      fixture.persistUsage = true;
      await app.register(usageDetailRoutes);
      const id = '92f3b639-9985-4d36-acc5-67a0c427324b';
      let writtenResponse = '';
      usageQuery.mockImplementation(async (sql: string, values?: unknown[]) => {
        if (sql.includes('RETURNING id')) return { rows: [{ id }], rowCount: 1 };
        if (sql.includes('INSERT INTO usage_log_details')) {
          writtenResponse = String(values?.[7]);
        }
        if (sql.includes('LEFT JOIN usage_log_details')) {
          return {
            rows: [
              {
                id,
                endpoint: 'messages',
                gatewayCurl: 'fixture curl',
                clientRequest: {},
                upstreamRequest: {},
                upstreamResponse: JSON.parse(writtenResponse),
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      });
      const searchResult = {
        type: 'web_search_tool_result',
        tool_use_id: 'search_1',
        content: [
          { type: 'web_search_result', title: 'Late result', url: 'https://example.test/result' },
        ],
      };
      const citation = {
        type: 'web_search_result_location',
        title: 'Late result',
        url: 'https://example.test/result',
      };
      const thinking = '汉字'.repeat(repetitions);
      const answer = 'The search returned one result.';
      const events = [
        { type: 'message_start', message: { id: 'msg_1', type: 'message', content: [] } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        },
        ...Array.from({ length: 3000 }, () => ({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking },
        })),
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: {
            type: 'server_tool_use',
            id: 'search_1',
            name: 'web_search',
            input: { query: 'fixture' },
          },
        },
        { type: 'content_block_stop', index: 1 },
        { type: 'content_block_start', index: 2, content_block: searchResult },
        { type: 'content_block_stop', index: 2 },
        { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: answer } },
        { type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation } },
        { type: 'content_block_stop', index: 3 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 3000 },
        },
        { type: 'message_stop' },
      ];
      const stream = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
      expect(Buffer.byteLength(stream)).toBeGreaterThan(256 * 1024);
      const bytes = Buffer.from(stream);
      const chunks = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < bytes.length; offset += 4093) {
            controller.enqueue(bytes.subarray(offset, offset + 4093));
          }
          controller.close();
        },
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(chunks, {
            headers: { 'content-type': 'text/event-stream', 'set-cookie': 'private=fixture' },
          }),
        ),
      );

      const clientResponse = await app.inject({
        method: 'POST',
        url: '/v1/messages',
        payload: { model: 'deepseek-flash', stream: true, messages: [] },
      });
      expect(clientResponse.statusCode).toBe(200);
      expect(clientResponse.rawPayload.equals(bytes)).toBe(true);
      expect(Buffer.byteLength(writtenResponse)).toBeLessThanOrEqual(256 * 1024);
      const saved: unknown = JSON.parse(writtenResponse);
      expect(saved).toMatchObject({
        headers: { 'set-cookie': '[REDACTED]' },
        body: {
          stop_reason: 'end_turn',
          content: expect.arrayContaining([
            expect.objectContaining({ type: 'server_tool_use', id: 'search_1' }),
            searchResult,
            { type: 'text', text: answer, citations: [citation] },
          ]),
        },
      });
      if (clipped) expect(saved).toHaveProperty('body._capture', { truncated: true });
      else {
        expect(saved).not.toHaveProperty('body._capture');
        expect(saved).toHaveProperty('body.content.0.thinking', thinking.repeat(3000));
      }
      expect(saved).not.toHaveProperty('preview');
      expect(saved).not.toHaveProperty('body.events');

      const detail = await app.inject(`/api/admin/usage/logs/${id}/detail`);
      expect(detail.statusCode).toBe(200);
      expect(detail.json().detail.upstreamResponse).toEqual(saved);
    },
  );

  it('preserves documents, native tools, and search results in a streamed DeepSeek response', async () => {
    fixture.provider = 'deepseek';
    const request = {
      model: 'deepseek-flash',
      stream: true,
      max_tokens: 256,
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'document',
              source: {
                type: 'file',
                file_id: sealDeepSeekFile(
                  'file-api-fixture',
                  Math.floor(Date.now() / 1000) + 3600,
                  { keyId: fixture.keyId, providerId: 'fixture-provider' },
                ),
              },
            },
            { type: 'text', text: 'Read the document and check the source.' },
          ],
        },
      ],
    };
    const events = [
      {
        type: 'message_start',
        message: { usage: { input_tokens: 40000, cache_read_input_tokens: 300 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'server_tool_use', name: 'web_search' },
      },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'The result.' } },
      { type: 'message_delta', usage: { output_tokens: 12 } },
      { type: 'message_stop' },
    ];
    const body = events
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join('');
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(body, {
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    vi.stubGlobal('fetch', upstream);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: {
        'x-api-key': 'xr_fixture',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'files-api-2025-04-14',
      },
      payload: request,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(body);
    expect(upstream).toHaveBeenCalledWith(
      'https://example.invalid/anthropic/v1/messages',
      expect.objectContaining({
        body: JSON.stringify({
          ...request,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'document', source: { type: 'file', file_id: 'file-api-fixture' } },
                request.messages[0]?.content[1],
              ],
            },
          ],
        }),
        headers: expect.objectContaining({
          'x-api-key': 'fixture-upstream-key',
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'files-api-2025-04-14',
        }),
        redirect: 'error',
      }),
    );
    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: 'messages',
        usage: expect.objectContaining({
          inputTokens: 40300,
          cachedInputTokens: 300,
          outputTokens: 12,
        }),
      }),
    );
  });

  it('passes the original DeepSeek API error through', async () => {
    fixture.provider = 'deepseek';
    const body = {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Input too long' },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(Response.json(body, { status: 400 })),
    );
    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: { model: 'deepseek-flash', messages: [] },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual(body);
  });

  it('uploads through the configured provider and refuses to use the reference with another key', async () => {
    fixture.provider = 'deepseek';
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: 'file-api-other',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      }),
    );
    vi.stubGlobal('fetch', upstream);
    const input = new FormData();
    input.append('file', new Blob(['this is the text'], { type: 'text/plain' }), 'note.txt');
    const encoded = new Request('https://example.invalid/v1/files', {
      method: 'POST',
      body: input,
    });
    const upload = await app.inject({
      method: 'POST',
      url: '/v1/files',
      headers: Object.fromEntries(encoded.headers),
      payload: Buffer.from(await encoded.arrayBuffer()),
    });
    expect(upload.statusCode).toBe(200);
    expect(upload.json().id).toMatch(/^file-xr-/);
    const [url, options] = upstream.mock.calls[0] ?? [];
    expect(String(url)).toBe('https://example.invalid/files');
    expect(options?.body).toBeInstanceOf(FormData);
    expect((options?.body as FormData).get('purpose')).toBe('user_data');
    fixture.keyId = 'second-key';
    const response = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'deepseek-flash',
        messages: [
          {
            role: 'user',
            content: [{ type: 'document', source: { type: 'file', file_id: upload.json().id } }],
          },
        ],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('file_reference_unavailable');
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
