/**
 * openai_responses 上游适配器（二期占位）。
 *
 * cc-switch src-tauri/src/proxy/providers/transform_responses.rs（2951 行）与
 * streaming_responses.rs（4775 行）的完整移植在二期进行；当前导出签名对齐的
 * stub，getAdapter('openai_responses') 返回 undefined（引擎 fail closed），
 * 本文件的入口绝不静默改写请求。
 */
import type { ConversionContext, ConversionResponse, ConversionResponseInput } from './types.js';
import { TransformError } from './types.js';

/** Responses 入站 → openai_responses 上游请求体（二期：透传 + 私有扩展规整）。 */
export function convertResponsesRequestToResponses(_body: unknown, _context: ConversionContext): unknown {
  throw new TransformError('openai_responses 上游适配器尚未实现（二期开放）');
}

/** openai_responses 上游响应 → Responses 客户端响应（二期）。 */
export async function convertResponsesResponseToResponses(
  _response: ConversionResponseInput,
  _context: ConversionContext,
): Promise<ConversionResponse> {
  throw new TransformError('openai_responses 上游适配器尚未实现（二期开放）');
}
