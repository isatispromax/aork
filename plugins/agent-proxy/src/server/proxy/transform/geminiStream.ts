/**
 * gemini_native 上游 SSE 流式转换（二期占位）。
 *
 * cc-switch src-tauri/src/proxy/providers/streaming_gemini.rs（1121 行）的
 * 完整移植在二期进行；当前导出签名对齐的 stub。
 */
import { TransformError } from './types.js';

/** gemini_native SSE → generateContent SSE 流式转换（二期）。 */
export async function* createGeminiSseStreamFromGemini(
  _upstream: ReadableStream<Uint8Array>,
  _collector: unknown,
): AsyncGenerator<Uint8Array, void, unknown> {
  throw new TransformError('gemini_native 流式适配器尚未实现（二期开放）');
  yield* [];
}
