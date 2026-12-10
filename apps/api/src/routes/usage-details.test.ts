/**
 * @created 2026-08-28
 * @description 验证调用明细接口的流式响应展示和凭据保护。
 * @author yunhungo
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setRuntimeSecretsForTests } from '../runtime-secrets';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock('../db/client', () => ({
  getPool: () => ({ query }),
}));

vi.mock('../lib/admin-auth', () => ({
  requireAdmin: async () => undefined,
}));

import { encryptJson } from '../lib/crypto';
import { usageDetailRoutes } from './usage-details';

const usageLogId = '11111111-1111-4111-8111-111111111111';
const rawKey = 'xr_test-secret';
const rawUpstreamKey = 'upstream-test-secret';

function detailRow() {
  return {
    id: usageLogId,
    requestId: 'request-123',
    endpoint: 'chat.completions',
    requestedModel: 'gpt-test',
    upstreamModel: 'gpt-upstream',
    createdAt: '2026-08-28T00:00:00.000Z',
    gatewayCurl: 'curl placeholder',
    upstreamCurl: 'curl upstream placeholder',
    clientRequest: {
      method: 'POST',
      url: 'https://router.test/v1/chat/completions',
      headers: { authorization: '[REDACTED]' },
      body: { model: 'gpt-test' },
    },
    upstreamRequest: {
      method: 'POST',
      url: 'https://upstream.test/v1/messages',
      headers: { authorization: '[REDACTED]' },
      body: { model: 'gpt-upstream', stream: false },
    },
    upstreamResponse: null,
    error: null,
    capturedAt: '2026-08-28T00:00:00.000Z',
    expiresAt: '2026-09-27T00:00:00.000Z',
    routerApiTokenCiphertext: encryptJson(rawKey),
    upstreamApiTokenCiphertext: encryptJson(rawUpstreamKey),
  };
}

describe('usage detail credentials', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    setRuntimeSecretsForTests({
      ENCRYPTION_KEY: 'test-encryption-key-with-enough-length',
      JWT_SECRET: 'test-jwt-secret-with-enough-length',
    });
    query.mockReset();
    query.mockResolvedValue({ rows: [detailRow()], rowCount: 1 });
    app = Fastify();
    await app.register(usageDetailRoutes);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('keeps the default detail CURL redacted', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/admin/usage/logs/${usageLogId}/detail`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().detail.gatewayCurl).toContain('Bearer <ROUTER_API_KEY>');
    expect(response.body).not.toContain(rawKey);
  });

  it('decrypts the key only for the explicit preserve-key endpoint', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/admin/usage/logs/${usageLogId}/detail/curl-with-key`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().curl).toContain(`Authorization: Bearer ${rawKey}`);
    expect(response.json().curl).not.toContain('<ROUTER_API_KEY>');
  });

  it.each([
    ['client', 'curl', rawKey, 'https://router.test/v1/chat/completions'],
    ['client', 'javascript', rawKey, 'https://router.test/v1/chat/completions'],
    ['upstream', 'curl', rawUpstreamKey, 'https://upstream.test/v1/messages'],
    ['upstream', 'javascript', rawUpstreamKey, 'https://upstream.test/v1/messages'],
  ])('copies %s %s with its preserved key', async (scope, format, key, url) => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/admin/usage/logs/${usageLogId}/detail/copy-with-key?scope=${scope}&format=${format}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().content).toContain(key);
    expect(response.json().content).toContain(url);
    expect(response.json().content).not.toContain('[REDACTED]');
  });

  it('keeps both client and upstream keys out of default detail responses', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/admin/usage/logs/${usageLogId}/detail`,
    });

    expect(response.body).not.toContain(rawKey);
    expect(response.body).not.toContain(rawUpstreamKey);
    expect(response.json().detail.upstreamCurl).toContain('Bearer <UPSTREAM_CREDENTIAL>');
  });

  it('shows search results and citations from a previously stored Messages stream', async () => {
    const searchResult = {
      type: 'web_search_tool_result',
      tool_use_id: 'srvtoolu_1',
      content: [{ type: 'web_search_result', title: 'Example source', url: 'https://example.com' }],
    };
    const citation = {
      type: 'web_search_result_location',
      title: 'Example source',
      url: 'https://example.com',
    };
    const events = [
      {
        type: 'message_start',
        message: { id: 'msg_1', type: 'message', content: [], usage: { input_tokens: 20 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'server_tool_use', name: 'web_search', id: 'srvtoolu_1', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"query":"test",' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: `"api_key":"${rawUpstreamKey}"}` },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: searchResult },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Found ' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'a source.' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'citations_delta', citation } },
      { type: 'content_block_stop', index: 2 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 5, server_tool_use: { web_search_requests: 1, tool_search: 1 } },
      },
      { type: 'message_stop' },
    ];
    query.mockResolvedValueOnce({
      rows: [
        {
          ...detailRow(),
          endpoint: 'messages',
          upstreamResponse: {
            status: 200,
            body: { stream: true, events, truncated: false },
          },
        },
      ],
    });

    const response = await app.inject(`/api/admin/usage/logs/${usageLogId}/detail`);

    expect(response.statusCode).toBe(200);
    expect(response.json().detail.upstreamResponse.body).toEqual({
      id: 'msg_1',
      type: 'message',
      content: [
        {
          type: 'server_tool_use',
          name: 'web_search',
          id: 'srvtoolu_1',
          input: { query: 'test', api_key: '[REDACTED]' },
        },
        searchResult,
        { type: 'text', text: 'Found a source.', citations: [citation] },
      ],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 20,
        output_tokens: 5,
        server_tool_use: { web_search_requests: 1, tool_search: 1 },
      },
    });
    expect(response.body).not.toContain(rawUpstreamKey);
  });

  it('shows the saved part of a legacy Messages preview as JSON and marks it incomplete', async () => {
    const preview = JSON.stringify({
      status: 200,
      body: {
        stream: true,
        truncated: true,
        events: [
          { type: 'message_start', message: { id: 'msg_legacy', type: 'message', content: [] } },
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '' },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: 'partial' },
          },
        ],
      },
    });
    query.mockResolvedValueOnce({
      rows: [
        {
          ...detailRow(),
          endpoint: 'messages',
          upstreamResponse: {
            _truncated: true,
            originalBytes: Buffer.byteLength(preview),
            preview,
          },
        },
      ],
    });

    const response = await app.inject(`/api/admin/usage/logs/${usageLogId}/detail`);

    expect(response.statusCode).toBe(200);
    expect(response.json().detail.upstreamResponse).toEqual({
      status: 200,
      body: {
        id: 'msg_legacy',
        type: 'message',
        content: [{ type: 'thinking', thinking: 'partial' }],
        _capture: { incomplete: true, truncated: true },
      },
    });
  });

  it('reports that older details do not have a preserved key', async () => {
    query.mockResolvedValueOnce({
      rows: [{ ...detailRow(), routerApiTokenCiphertext: null }],
      rowCount: 1,
    });

    const response = await app.inject({
      method: 'GET',
      url: `/api/admin/usage/logs/${usageLogId}/detail/curl-with-key`,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: 'credential_unavailable' } });
  });
});
