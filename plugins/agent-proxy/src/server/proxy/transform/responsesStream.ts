/**
 * openai_responses 上游 SSE 流式转换（二期占位）。
 *
 * cc-switch src-tauri/src/proxy/providers/streaming_responses.rs（4775 行）的
 * 完整移植在二期进行；当前导出签名对齐的 stub。
 */
import { TransformError } from './types.js';

/** openai_responses SSE → Responses SSE 流式转换（二期：native 透传 + 事件修复）。 */
export async function* createResponsesSseStreamFromResponses(
  _upstream: ReadableStream<Uint8Array>,
  _collector: unknown,
): AsyncGenerator<Uint8Array, void, unknown> {
  throw new TransformError('openai_responses 流式适配器尚未实现（二期开放）');
  yield* [];
}
