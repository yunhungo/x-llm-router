/**
 * @created 2026-08-11
 * @description 定义网关端点、上游适配器和流式响应的契约。
 * @author yunhungo
 */
import type { ProviderRuntime } from '../services/providers';
import type { TokenUsage } from '../services/usage';

export type GatewayEndpoint = 'responses' | 'chat.completions';
export type GatewayRequestEndpoint = GatewayEndpoint | 'messages';
export type GatewayResponseMode = 'passthrough' | 'responses-to-chat-completions';

export interface PreparedUpstreamRequest {
  endpoint: GatewayEndpoint;
  path: string;
  body: Record<string, unknown>;
  clientWantsStream: boolean;
  includeUsageInStream: boolean;
  expectsSseOnSuccess: boolean;
  responseMode: GatewayResponseMode;
}

export interface GatewayStreamBridge {
  readonly usage: TokenUsage;
  readonly completedResponse: Record<string, unknown> | null;
  readonly errorCode: string | undefined;
  readonly hasGeneratedOutput: boolean;
  readonly hasVisibleOutput: boolean;
  feed(chunk: Uint8Array, final?: boolean): Uint8Array[];
}

export interface ProviderCapabilities {
  upstreamApis: GatewayEndpoint[];
  gatewayApis: GatewayEndpoint[];
  supportsOAuth: boolean;
}

export interface ProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly defaultApiBaseUrl?: string;
  readonly defaultModel?: string;
  readonly capabilities: ProviderCapabilities;
  prepareRequest(
    endpoint: GatewayEndpoint,
    body: Record<string, unknown>,
    provider: ProviderRuntime,
  ): PreparedUpstreamRequest;
  transformJsonResponse(prepared: PreparedUpstreamRequest, payload: unknown): unknown;
  createStreamBridge(prepared: PreparedUpstreamRequest): GatewayStreamBridge;
}
