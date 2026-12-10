/**
 * @created 2026-12-10
 * @description 将 Messages 流式事件组装为有大小限制的调用明细，优先保留联网结果。
 * @author yunhungo
 */

type JsonRecord = Record<string, unknown>;
type Priority = 0 | 1 | 2 | 3;
const MESSAGE_METADATA_BYTES = 16 * 1024;

export function jsonRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? 'null');
}

function priority({ type }: JsonRecord): Priority {
  if (type === 'web_search_tool_result' || type === 'web_fetch_tool_result') return 0;
  if (type === 'text') return 2;
  if (type === 'thinking' || type === 'redacted_thinking') return 3;
  return 1;
}

function stringPrefix(value: string, bytes: number): string {
  if (jsonBytes(value) - 2 <= bytes) return value;
  let low = 0;
  let high = Math.min(value.length, bytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonBytes(value.slice(0, middle)) - 2 <= bytes) low = middle;
    else high = middle - 1;
  }
  const last = value.charCodeAt(low - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? low - 1 : low);
}

function fitContentBlock(block: JsonRecord, bytes: number): JsonRecord | undefined {
  if (jsonBytes(block) <= bytes) return block;

  if (Array.isArray(block.content)) {
    const content: unknown[] = [];
    const result = { ...block, content };
    let available = bytes - jsonBytes(result);
    if (available < 0) return undefined;
    for (const value of block.content) {
      const item = jsonRecord(value);
      let kept: unknown = value;
      let size = jsonBytes(value) + 1;
      if (size > available && item?.type === 'web_search_result') {
        kept = { type: item.type, title: item.title, url: item.url };
        size = jsonBytes(kept) + 1;
      }
      if (size <= available) {
        content.push(kept);
        available -= size;
      }
    }
    return result;
  }

  const field = block.type === 'text' ? 'text' : 'thinking';
  const value = block[field];
  if (typeof value === 'string') {
    const result = { ...block, [field]: '' };
    const available = bytes - jsonBytes(result);
    if (available >= 0) return { ...result, [field]: stringPrefix(value, available) };
    return undefined;
  }

  const { type, id, name, tool_use_id: toolUseId } = block;
  const label = { type, id, name, tool_use_id: toolUseId };
  return jsonBytes(label) <= bytes ? label : undefined;
}

const deltaFields = new Map([
  ['text_delta', 'text'],
  ['thinking_delta', 'thinking'],
  ['signature_delta', 'signature'],
]);

interface CapturedBlock {
  content: JsonRecord;
  inputJson: string | null;
  stopped: boolean;
}

export class MessagesStreamSnapshot {
  private readonly blocks = new Map<number, CapturedBlock>();
  private readonly remaining: [number, number, number, number];
  private metadata: JsonRecord | undefined;
  private error: JsonRecord | undefined;
  private complete = false;
  private incomplete = false;
  private truncated = false;
  private nextIndex = 0;

  constructor(maxBytes: number) {
    // Each category has its own working limit so long text cannot crowd out a later tool result.
    this.remaining = [maxBytes, maxBytes, maxBytes, maxBytes];
  }

  add(value: unknown): void {
    const event = jsonRecord(value);
    if (!event || this.complete) return;
    switch (event.type) {
      case 'message_start': {
        const message = jsonRecord(event.message);
        if (!message || this.metadata) {
          this.incomplete = true;
          return;
        }
        const { content, ...metadata } = message;
        this.metadata = {};
        this.addMetadata(metadata);
        if (Array.isArray(content)) {
          content.forEach((block, index) => {
            this.startBlock(index, block);
            this.stopBlock(index);
          });
        }
        break;
      }
      case 'content_block_start':
        this.startBlock(event.index, event.content_block);
        break;
      case 'content_block_delta': {
        const block = typeof event.index === 'number' ? this.blocks.get(event.index) : undefined;
        const delta = jsonRecord(event.delta);
        if (block && !block.stopped && delta) this.addDelta(block, delta);
        else this.incomplete = true;
        break;
      }
      case 'content_block_stop':
        this.stopBlock(event.index);
        break;
      case 'message_delta': {
        const usage = jsonRecord(event.usage);
        this.addMetadata({
          ...jsonRecord(event.delta),
          ...(usage && { usage: { ...jsonRecord(this.metadata?.usage), ...usage } }),
        });
        break;
      }
      case 'message_stop':
        this.complete = true;
        break;
      case 'error':
        this.error = jsonRecord(event.error);
        this.incomplete = true;
        break;
    }
  }

  snapshot(previouslyTruncated = false): JsonRecord {
    const content = [...this.blocks.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, block]) => block.content);
    const incomplete =
      !this.metadata ||
      !this.complete ||
      this.incomplete ||
      [...this.blocks.values()].some((block) => !block.stopped);
    const truncated = this.truncated || previouslyTruncated;
    if (!this.metadata && this.error && content.length === 0) {
      return { type: 'error', error: this.error };
    }
    return {
      ...this.metadata,
      type: 'message',
      ...((incomplete || truncated) && {
        _capture: { ...(incomplete && { incomplete }), ...(truncated && { truncated }) },
      }),
      ...(this.error && { error: this.error }),
      content,
    };
  }

  private addMetadata(patch: JsonRecord): void {
    const metadata = { ...this.metadata, ...patch };
    if (jsonBytes(metadata) <= MESSAGE_METADATA_BYTES) this.metadata = metadata;
    else this.truncated = true;
  }

  private startBlock(index: unknown, value: unknown): void {
    const block = jsonRecord(value);
    if (
      typeof index !== 'number' ||
      !Number.isSafeInteger(index) ||
      index < this.nextIndex ||
      !block
    ) {
      this.incomplete = true;
      return;
    }
    if (index !== this.nextIndex) this.incomplete = true;
    this.nextIndex = index + 1;
    const group = priority(block);
    const fitted = fitContentBlock(block, this.remaining[group] - 1);
    if (fitted !== block) this.truncated = true;
    if (!fitted) return;
    this.remaining[group] -= jsonBytes(fitted) + 1;
    this.blocks.set(index, {
      content: {
        ...fitted,
        ...(Array.isArray(fitted.citations) && { citations: [...fitted.citations] }),
      },
      inputJson: '',
      stopped: false,
    });
  }

  private addDelta(block: CapturedBlock, delta: JsonRecord): void {
    const group = priority(block.content);
    if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
      if (block.inputJson === null || delta.partial_json === '') return;
      delete block.content.input;
      const bytes = jsonBytes(delta.partial_json) - 2;
      if (bytes > this.remaining[group]) {
        block.inputJson = null;
        this.truncated = true;
      } else {
        block.inputJson += delta.partial_json;
        this.remaining[group] -= bytes;
      }
      return;
    }
    if (delta.type === 'citations_delta' && jsonRecord(delta.citation)) {
      const citations = Array.isArray(block.content.citations) ? block.content.citations : [];
      const bytes = jsonBytes(delta.citation) + (citations.length ? 1 : 16);
      if (bytes > this.remaining[group]) this.truncated = true;
      else {
        citations.push(delta.citation);
        block.content.citations = citations;
        this.remaining[group] -= bytes;
      }
      return;
    }
    const field = typeof delta.type === 'string' ? deltaFields.get(delta.type) : undefined;
    if (!field || typeof delta[field] !== 'string') {
      this.incomplete = true;
      return;
    }
    const value = delta[field];
    const previous = block.content[field];
    const overhead = typeof previous === 'string' ? 0 : field.length + 6;
    if (this.remaining[group] < overhead) {
      this.truncated = true;
      return;
    }
    const prefix = stringPrefix(value, this.remaining[group] - overhead);
    block.content[field] = (typeof previous === 'string' ? previous : '') + prefix;
    if (prefix !== value) this.truncated = true;
    this.remaining[group] =
      prefix === value ? this.remaining[group] - jsonBytes(prefix) + 2 - overhead : 0;
  }

  private stopBlock(index: unknown): void {
    const block = typeof index === 'number' ? this.blocks.get(index) : undefined;
    if (!block || block.stopped) return;
    block.stopped = true;
    if (block.inputJson === '') return;
    if (block.inputJson !== null) {
      try {
        block.content.input = JSON.parse(block.inputJson);
      } catch {
        this.incomplete = true;
      }
    }
    block.inputJson = '';
  }
}

export function limitStoredMessagesResponse(
  response: JsonRecord,
  maxBytes: number,
): JsonRecord | undefined {
  const body = jsonRecord(response.body);
  if (body?.type !== 'message' || !Array.isArray(body.content)) return undefined;
  if (jsonBytes(response) <= maxBytes) return response;

  const { content, _capture, ...metadata } = body;
  const capture = { ...jsonRecord(_capture), truncated: true };
  let stored: JsonRecord = { ...response, body: { ...metadata, _capture: capture, content: [] } };
  let available = maxBytes - jsonBytes(stored);
  if (available < 0) {
    stored.headers = {};
    available = maxBytes - jsonBytes(stored);
  }
  if (available < 0) {
    stored = { status: response.status, body: { type: 'message', _capture: capture, content: [] } };
    available = maxBytes - jsonBytes(stored);
  }
  const blocks = content.map((value: unknown, index: number) => ({
    block: jsonRecord(value),
    index,
  }));
  const retained = new Map<number, JsonRecord>();
  for (const group of [0, 1, 2, 3]) {
    for (const { block, index } of blocks) {
      if (!block || priority(block) !== group) continue;
      const fitted = fitContentBlock(block, available - 1);
      if (!fitted) continue;
      retained.set(index, fitted);
      available -= jsonBytes(fitted) + 1;
    }
  }
  return {
    ...stored,
    body: {
      ...jsonRecord(stored.body),
      content: blocks.flatMap(({ index }) => {
        const block = retained.get(index);
        return block ? [block] : [];
      }),
    },
  };
}
