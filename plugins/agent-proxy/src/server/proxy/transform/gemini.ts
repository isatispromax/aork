/**
 * gemini_native 上游适配器（二期占位）。
 *
 * cc-switch src-tauri/src/proxy/providers/transform_gemini.rs（1666 行）与
 * gemini_shadow/gemini_schema 的完整移植在二期进行；当前导出签名对齐的
 * stub，getAdapter('gemini_native') 返回 undefined（引擎 fail closed）。
 */
import type { ConversionContext, ConversionResponse, ConversionResponseInput } from './types.js';
import { TransformError } from './types.js';

/** generateContent 入站 → gemini_native 上游请求体（二期：native 透传为主）。 */
export function convertGeminiRequestToGemini(_body: unknown, _context: ConversionContext): unknown {
  throw new TransformError('gemini_native 上游适配器尚未实现（二期开放）');
}

/** gemini_native 上游响应 → generateContent 客户端响应（二期）。 */
export async function convertGeminiResponseToGemini(
  _response: ConversionResponseInput,
  _context: ConversionContext,
): Promise<ConversionResponse> {
  throw new TransformError('gemini_native 上游适配器尚未实现（二期开放）');
}
