/**
 * @created 2026-12-09
 * @description 绑定 DeepSeek 文件引用与上传时使用的虚拟 Key 和上游。
 * @author yunhungo
 */
import { z } from 'zod';

import { decryptJson, encryptJson } from '../lib/crypto';
import type { ProviderRuntime } from '../services/providers';

const fileReferencePrefix = 'file-xr-';
const fileReferenceSchema = z.object({
  kind: z.literal('deepseek-file'),
  fileId: z.string().regex(/^file-api-[\w-]+$/),
  keyId: z.string(),
  providerId: z.string(),
  expiresAt: z.number().int(),
});

type FileReference = z.infer<typeof fileReferenceSchema>;
export type FileOwner = Pick<FileReference, 'keyId' | 'providerId'>;

export function sealDeepSeekFile(fileId: string, expiresAt: number, owner: FileOwner): string {
  const reference = fileReferenceSchema.parse({
    kind: 'deepseek-file',
    fileId,
    expiresAt,
    ...owner,
  });
  return fileReferencePrefix + encryptJson(reference);
}

function openDeepSeekFile(reference: unknown, owner: FileOwner): string {
  try {
    if (typeof reference !== 'string' || !reference.startsWith(fileReferencePrefix)) {
      throw new Error('Invalid file reference');
    }
    const value = fileReferenceSchema.parse(
      decryptJson(reference.slice(fileReferencePrefix.length)),
    );
    if (
      value.keyId === owner.keyId &&
      value.providerId === owner.providerId &&
      value.expiresAt * 1000 > Date.now()
    ) {
      return value.fileId;
    }
  } catch {
    // Provider IDs and invalid envelopes are equally unavailable to a virtual key.
  }
  throw Object.assign(new Error('The uploaded file is unavailable for this API key.'), {
    statusCode: 400,
    code: 'file_reference_unavailable',
  });
}

function resolveContent(content: unknown, owner: FileOwner): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((part: unknown) => {
    if (!part || typeof part !== 'object' || !('type' in part)) return part;
    if (part.type === 'tool_result' && 'content' in part) {
      return { ...part, content: resolveContent(part.content, owner) };
    }
    if (
      (part.type === 'document' || part.type === 'image') &&
      'source' in part &&
      part.source &&
      typeof part.source === 'object' &&
      'type' in part.source &&
      part.source.type === 'file'
    ) {
      const fileId = openDeepSeekFile(
        'file_id' in part.source ? part.source.file_id : undefined,
        owner,
      );
      return { ...part, source: { ...part.source, file_id: fileId } };
    }
    return part;
  });
}

export function resolveDeepSeekFileReferences(messages: unknown, owner: FileOwner): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message: unknown) =>
    message && typeof message === 'object' && 'content' in message
      ? { ...message, content: resolveContent(message.content, owner) }
      : message,
  );
}

export function deepSeekFilesTarget(provider: ProviderRuntime): { url: URL; apiKey: string } {
  if (provider.provider !== 'deepseek' || provider.authType !== 'api_key' || !provider.apiKey) {
    throw Object.assign(new Error('This upstream does not support the Files API.'), {
      statusCode: 400,
      code: 'provider_api_mode_mismatch',
    });
  }
  const url = new URL(provider.baseUrl);
  url.pathname = url.pathname.replace(/\/$/, '').replace(/(?:\/anthropic)?\/v1$/, '') + '/files';
  return { url, apiKey: provider.apiKey };
}
