// 从拉取列表选中模型后，把查到的已知参数换成各应用的字段格式补进这一行。
// 统一规则：只补空着的字段，用户填过的值一律不动；布尔和模态只往「支持」方向补。
//
// 裁剪版（源：/home/isatis/gh/cc-switch/src/components/providers/forms/modelMetadataFill.ts）：
// - KnownModelMetadata / ResolvedModelMetadata 改自 ../shared/modelMetadata（零宿主依赖副本）；
// - 类型 import 仅保留 CodexCatalogModel（../shared/types）；
// - 删除 OpenClawModel / ZCodeModel / OpenCodeModel / HermesModel / WorkBuddyModel /
//   CodebuddyModelConfig / KimiModel / Pi(piThinkingProfiles、piThinkingLevelMap、
//   piPresetThinkingFor、piSendsReasoningEffort、piCompletionsThinking) 与 fillAgyModel：
//   aork 仅移植 claude/codex/gemini 三应用；
// - claude / gemini 的模型在配置里是 env 字符串（无结构化目录行可补），cc-switch 原版即
//   没有对应 fill 函数，本裁剪版与其一致——填充路径实际只有 codex 的目录行补全。

import type { CodexCatalogModel } from '../shared/types.js';
import type { KnownModelMetadata } from '../shared/modelMetadata.js';

/** fillCodexCatalogModel 的行形状：目录行全行或表单的补丁（可选键允许显式 undefined，
 * exactOptionalPropertyTypes 下用本别名表达）。 */
type CodexCatalogModelPatchSource = {
  [K in keyof Pick<CodexCatalogModel, 'contextWindow' | 'reasoningLevels' | 'inputModalities'>]?:
    CodexCatalogModel[K] | undefined;
};

/** 补全前后是否不同：没补上任何字段时不提示用户。 */
export const metadataFilledAnything = (before: unknown, after: unknown) =>
  JSON.stringify(before) !== JSON.stringify(after);

const isBlank = (value: unknown) =>
  value === undefined || value === null || String(value).trim() === '';

/** 只认文字和图片两种输入（Codex 的模态字段只有这两种）。 */
function textImageModalities(
  modalities: string[] | undefined,
): string[] | undefined {
  if (!modalities) return undefined;
  return modalities.includes("image") ? ["text", "image"] : ["text"];
}

export function fillCodexCatalogModel<T extends CodexCatalogModelPatchSource>(
  row: T,
  metadata: KnownModelMetadata,
  knownLevels: readonly string[],
): T {
  const next = { ...row };
  if (isBlank(row.contextWindow) && metadata.contextWindow) {
    next.contextWindow = String(metadata.contextWindow);
  }
  if (!row.reasoningLevels?.length && metadata.reasoningEfforts) {
    // 按 Codex 的档位顺序排，丢掉它不认识的值。
    const levels = knownLevels.filter((level) =>
      metadata.reasoningEfforts?.includes(level),
    );
    if (levels.length > 0) next.reasoningLevels = levels;
  }
  // 只补「支持图片」：没写时后端按注册表判断、认不出就当支持；查到只收文字就写
  // ["text"] 会关掉 Codex 的图片入口，而编辑界面又没有改回来的地方（#8682）。
  if (!row.inputModalities && metadata.inputModalities?.includes("image")) {
    const modalities = textImageModalities(metadata.inputModalities);
    if (modalities) next.inputModalities = modalities;
  }
  return next;
}
