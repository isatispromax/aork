/**
 * SSE 分帧，移植自 cc-switch proxy/sse.rs:3-150。
 *
 * - 事件边界按 WHATWG SSE 行结束符识别：\r\n、\n、裸 \r；事件块以空行结束
 *   （find_sse_block_from，sse.rs:42-81 的逐字节等价实现）。
 * - MAX_SSE_EVENT_BYTES = 64MiB（sse.rs:3）：单个事件超限即抛错，防止恶意/损坏
 *   流把内存吃穿。
 * - 扫描点：上一轮没找到分隔符时只回退最多 3 字节重新扫（\r\n\r 可能还在变成
 *   分隔符，sse.rs:84-92）；缓冲内容本身不截断，尾部不完整分隔符等下一字节。
 * - remainder（sse.rs:94-98）：上游省略末尾空行时，剩余文本作为最后一个事件上抛。
 */
export const MAX_SSE_EVENT_BYTES = 64 * 1024 * 1024;

/** strip_sse_field（sse.rs:6-9）：`field: value` / `field:value` 前缀剥离。 */
export function stripSseField(line: string, field: string): string | null {
  if (!line.startsWith(field)) return null;
  const afterField = line.slice(field.length);
  if (!afterField.startsWith(':')) return null;
  const value = afterField.slice(1);
  return value.startsWith(' ') ? value.slice(1) : value;
}

/** split_sse_lines（sse.rs:12-37）：WHATWG 三种行结束符切行。 */
export function splitSseLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 10 /* \n */) {
      lines.push(text.slice(start, index));
      index += 1;
      start = index;
    } else if (code === 13 /* \r */) {
      lines.push(text.slice(start, index));
      index += 1;
      if (index < text.length && text.charCodeAt(index) === 10) index += 1;
      start = index;
    } else {
      index += 1;
    }
  }
  lines.push(text.slice(start));
  return lines;
}

/** 事件块超限或流损坏。 */
export class SseFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SseFrameError';
  }
}

/**
 * 增量 SSE 事件块扫描器。feed() 吃任意字节分段（内部按 UTF-8 边界暂存解码），
 * 每出现一个完整事件块就回调一次；end() 冲刷并上抛尾部 remainder。
 */
export class SseBlockScanner {
  private buffer = '';
  /** buffer 里已确认「不可能存在分隔符起点」的位置，避免每轮从头重扫。 */
  private scanned = 0;
  private readonly decoder = new TextDecoder('utf-8', { fatal: false });
  private readonly onBlock: (block: string) => void;

  constructor(onBlock: (block: string) => void) {
    this.onBlock = onBlock;
  }

  feed(chunk: Uint8Array): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    this.scan(false);
  }

  /** 流结束：冲刷解码器，扫描剩余文本，并把尾部 remainder 作为最后一块上抛。 */
  end(): void {
    this.buffer += this.decoder.decode();
    this.scan(true);
    const remainder = this.buffer;
    this.buffer = '';
    this.scanned = 0;
    if (remainder.length > 0) this.onBlock(remainder);
  }

  /**
   * 找到从 from 起的第一个完整事件分隔符，返回 [块终点, 下一块起点]
   * （sse.rs:42-81 find_sse_block_from 的逐字节等价实现）。
   */
  private findBlockFrom(from: number): [number, number] | null {
    const bytes = this.buffer;
    let offset = from;
    while (offset < bytes.length) {
      let pos = -1;
      for (let i = offset; i < bytes.length; i += 1) {
        const code = bytes.charCodeAt(i);
        if (code === 10 || code === 13) {
          pos = i;
          break;
        }
      }
      if (pos === -1) return null;
      const start = pos;
      let firstEnd: number;
      let firstWasBareCr: boolean;
      if (bytes.charCodeAt(start) === 10) {
        firstEnd = start + 1;
        firstWasBareCr = false;
      } else {
        // 裸 CR vs CRLF：缓冲区结尾时再等一个字节。
        if (start + 1 >= bytes.length) return null;
        if (bytes.charCodeAt(start + 1) === 10) {
          firstEnd = start + 2;
          firstWasBareCr = false;
        } else {
          firstEnd = start + 1;
          firstWasBareCr = true;
        }
      }
      if (firstEnd >= bytes.length) return null;
      const second = bytes.charCodeAt(firstEnd);
      if (second === 10) return [start, firstEnd + 1];
      if (second === 13) {
        if (firstEnd + 1 < bytes.length && bytes.charCodeAt(firstEnd + 1) === 10) return [start, firstEnd + 2];
        if (firstWasBareCr) return [start, firstEnd + 1]; // 裸 CR 的 \r\r：立即出块
        if (firstEnd + 1 === bytes.length) return null; // 可能是 \n\r\n / \r\n\r\n 的开头，等下一字节
        return [start, firstEnd + 1];
      }
      offset = firstEnd;
    }
    return null;
  }

  private scan(final: boolean): void {
    for (;;) {
      const found = this.findBlockFrom(this.scanned);
      if (!found) break;
      const [blockEnd, nextStart] = found;
      const block = this.buffer.slice(0, blockEnd);
      if (block.length > MAX_SSE_EVENT_BYTES) {
        throw new SseFrameError(`SSE 事件超过 ${MAX_SSE_EVENT_BYTES} 字节上限，已中止该流`);
      }
      this.onBlock(block);
      this.buffer = this.buffer.slice(nextStart);
      this.scanned = 0;
    }
    if (!final) {
      // 尾部最多 3 字节可能是半个分隔符：下轮从这里重扫（sse.rs:86-92）。
      this.scanned = this.charBoundaryFloor(Math.max(0, this.buffer.length - 3));
    }
    if (this.buffer.length > MAX_SSE_EVENT_BYTES) {
      throw new SseFrameError(`SSE 事件超过 ${MAX_SSE_EVENT_BYTES} 字节上限，已中止该流`);
    }
  }

  /** 回退到 UTF-8 字符边界。 */
  private charBoundaryFloor(at: number): number {
    let position = at;
    while (position > 0 && (this.buffer.charCodeAt(position) & 0xc0) === 0x80) position -= 1;
    return position;
  }
}

/** 把字节流拆成完整 SSE 事件块（含结尾 remainder）的异步生成器。 */
export async function* sseBlocks(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const pending: string[] = [];
  let finished = false;
  const scanner = new SseBlockScanner(block => pending.push(block));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      scanner.feed(value);
      while (pending.length > 0) {
        const block = pending.shift();
        if (block !== undefined) yield block;
      }
    }
    scanner.end();
    while (pending.length > 0) {
      const block = pending.shift();
      if (block !== undefined) yield block;
    }
    finished = true;
  } finally {
    if (!finished) {
      try {
        await reader.cancel();
      } catch {
        // 上游已断开：忽略取消错误。
      }
    }
    reader.releaseLock();
  }
}
