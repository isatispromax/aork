// models.dev 公共数据（https://models.dev/api.json）的纯类型与 ID 归一化。
// 剥离版副本（源：/home/isatis/gh/cc-switch/src/lib/modelsDev.ts）：移除
// `import { invoke } from "@tauri-apps/api/core"`（:4）与
// `import { queryOptions } from "@tanstack/react-query"`（:5），随之删除
// fetchModelsDev（原 :56-61）与 modelsDevQueryOptions（原 :68-73）——恰是
// aork 插件禁止引入的宿主依赖。models.dev 在线查询如需恢复，走服务端
// fetch 后把数据作为参数注入 resolveModelMetadata（见 ./modelMetadata.ts），属二期。

export interface ModelsDevCost {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

export interface ModelsDevModalities {
  input?: string[];
  output?: string[];
}

export interface ModelsDevLimit {
  context?: number;
  input?: number;
  output?: number;
}

export interface ModelsDevReasoningOption {
  type?: string;
  values?: string[];
}

export interface ModelsDevModel {
  id?: string;
  name?: string;
  release_date?: string;
  cost?: ModelsDevCost;
  modalities?: ModelsDevModalities;
  limit?: ModelsDevLimit;
  reasoning?: boolean;
  reasoning_options?: ModelsDevReasoningOption[];
  // 转售 / 聚合商的条目指回原厂条目，形如 "zhipuai/glm-5"。
  canonical_model_id?: string;
  status?: string;
}

export interface ModelsDevProvider {
  id?: string;
  name?: string;
  // 供应商的 API 基址，按它把用户填的地址认成某一家。
  api?: string;
  models?: Record<string, ModelsDevModel>;
}

export type ModelsDevResponse = Record<string, ModelsDevProvider>;

/**
 * 去掉命名空间前缀（`vendor/`）、`:变体` 后缀和 `[1m]` 标记后小写，
 * 让同一个模型在不同供应商那里的写法落到同一个 ID 上。
 */
export function normalizeModelsDevModelId(modelId: string): string {
  const afterSlash = modelId.slice(modelId.lastIndexOf("/") + 1);
  const beforeColon = afterSlash.split(":")[0] ?? "";
  let normalized = beforeColon.trim().replace(/@/g, "-").toLowerCase();
  if (normalized.endsWith("[1m]")) {
    normalized = normalized.slice(0, -"[1m]".length).trim();
  }
  return normalized;
}
