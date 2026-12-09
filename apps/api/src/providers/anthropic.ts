/**
 * @created 2026-12-09
 * @description 准备 Anthropic Messages 兼容请求的上游地址和认证头。
 * @author yunhungo
 */
import type { IncomingHttpHeaders } from 'node:http';

import type { ProviderRuntime } from '../services/providers';

export function prepareMessagesRequest(
  provider: ProviderRuntime,
  input: Record<string, unknown>,
  headers: IncomingHttpHeaders,
) {
  if (
    provider.authType !== 'api_key' ||
    !provider.apiKey ||
    !['anthropic', 'deepseek'].includes(provider.provider)
  ) {
    throw Object.assign(new Error('This upstream does not support the Messages API.'), {
      statusCode: 400,
      code: 'provider_api_mode_mismatch',
    });
  }
  const model =
    typeof input.model === 'string' && input.model ? input.model : provider.defaultModel;
  if (!model) {
    throw Object.assign(new Error('A model is required.'), {
      statusCode: 400,
      code: 'model_required',
    });
  }

  const url = new URL(provider.baseUrl);
  const basePath = url.pathname.replace(/\/$/, '').replace(/(?:\/anthropic)?\/v1$/, '');
  url.pathname =
    basePath + (provider.provider === 'deepseek' ? '/anthropic/v1/messages' : '/v1/messages');
  const version = headers['anthropic-version'];
  const beta = headers['anthropic-beta'];
  const body: Record<string, unknown> = { ...input, model };
  return {
    url,
    body,
    headers: {
      'x-api-key': provider.apiKey,
      'anthropic-version': typeof version === 'string' ? version : '2023-06-01',
      ...(typeof beta === 'string' ? { 'anthropic-beta': beta } : {}),
    },
  };
}
