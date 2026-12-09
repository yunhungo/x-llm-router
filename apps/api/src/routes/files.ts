/**
 * @created 2026-12-09
 * @description 通过虚拟 Key 向 DeepSeek 转发有期限的文本附件上传。
 * @author yunhungo
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { deepSeekFilesTarget, sealDeepSeekFile } from '../providers/deepseek-files';
import { getProviderRuntime } from '../services/providers';
import { requireMessagesApiKey } from '../services/virtual-keys';

const maxTextBytes = 8 * 1024 * 1024;
const fileReceiptSchema = z
  .object({
    id: z.string().regex(/^file-api-[\w-]+$/),
    expires_at: z.number().int().positive(),
  })
  .passthrough();

async function textFile(body: Buffer, contentType: string): Promise<File | undefined> {
  try {
    const form = await new Response(new Uint8Array(body), {
      headers: { 'content-type': contentType },
    }).formData();
    const fields = form.getAll('file');
    const file = fields[0];
    if (
      fields.length === 1 &&
      file instanceof Blob &&
      file.type === 'text/plain' &&
      file.size <= maxTextBytes &&
      file.size > 0
    ) {
      return file;
    }
  } catch {
    // Invalid multipart data has the same response as a missing file.
  }
}

export async function filesRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });
  app.post<{ Body: Buffer }>(
    '/v1/files',
    {
      bodyLimit: maxTextBytes + 64 * 1024,
      onRequest: requireMessagesApiKey,
    },
    async (request, reply) => {
      const key = request.routerKey;
      if (!key) return;
      const file = Buffer.isBuffer(request.body)
        ? await textFile(request.body, request.headers['content-type'] ?? '')
        : undefined;
      if (!file) {
        return reply.code(400).send({
          error: {
            type: 'invalid_request_error',
            code: 'invalid_file_upload',
            message: 'Upload one nonempty text/plain file of at most 8 MiB.',
          },
        });
      }
      const provider = await getProviderRuntime(key.providerConnectionId, request.id, 'messages');
      const { url, apiKey } = deepSeekFilesTarget(provider);
      const upstreamBody = new FormData();
      upstreamBody.append('purpose', 'user_data');
      upstreamBody.append('expires_after[anchor]', 'created_at');
      upstreamBody.append('expires_after[seconds]', '3600');
      upstreamBody.append('file', file, file.name);

      const abort = new AbortController();
      reply.raw.once('close', () => {
        if (!reply.raw.writableEnded) abort.abort();
      });
      const upstream = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}` },
        body: upstreamBody,
        redirect: 'error',
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]),
      });
      const result: unknown = await upstream.json().catch(() => null);
      if (!upstream.ok) {
        return reply.code(upstream.status).send(
          result ?? {
            error: {
              type: 'api_error',
              message: 'The upstream file upload failed.',
            },
          },
        );
      }
      const receipt = fileReceiptSchema.safeParse(result);
      if (!receipt.success) {
        return reply.code(502).send({
          error: {
            type: 'api_error',
            code: 'invalid_file_receipt',
            message: 'The upstream did not return a valid file receipt.',
          },
        });
      }
      const { id, expires_at } = receipt.data;
      return reply.code(upstream.status).send({
        ...receipt.data,
        id: sealDeepSeekFile(id, expires_at, { keyId: key.id, providerId: provider.id }),
      });
    },
  );
}
