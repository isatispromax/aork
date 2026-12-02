import { z } from 'zod';
import { permissionSchema } from './interaction.js';
export const INPUT_CARDS = 'aork.interactions.input-cards@1';
export const STRUCTURED_FORM = 'aork.interactions.form@1';
const metadata = z.object({}).strict().nullish();
const display = { title: z.string().max(200).nullish(), description: z.string().max(500).nullish(), _meta: metadata };
const length = z.number().int().min(0).max(2000).nullish();
const boundedText = z.string().max(4000).refine(value => Array.from(value).length <= 2000);
/** One titled choice of an ACP enum: `const` is the value the Agent records, `title` what the
 * reader picks. Agents attach presentation-only keys (an option `_meta` preview or their own
 * extras); those are accepted and dropped, so only these three keys persist. */
const enumOption = z.object({ const: z.string().min(1).max(200), title: z.string().max(200).nullish(), description: z.string().max(500).nullish() });
const enumOptions = z.array(enumOption).min(1).max(16).refine(options => new Set(options.map(option => option.const)).size === options.length, 'Enum options must be distinct');
/** A plain choice list without titles: ACP's `enum`. */
const plainEnum = z.array(z.string().max(200)).min(1).max(16);
const stringField = z.object({ type: z.literal('string'), ...display, minLength: length, maxLength: length, enum: plainEnum.nullish(), oneOf: enumOptions.nullish(), anyOf: enumOptions.nullish(), default: boundedText.nullish() }).strict();
const numberFields = { ...display, minimum: z.number().finite().nullish(), maximum: z.number().finite().nullish(), default: z.number().finite().nullish() };
/** A multi-choice field: every item is one of the choices under `items`. ACP's own shapes are a
 * plain `enum` of strings or a titled `anyOf`; `oneOf` is accepted as the same titled list. */
const arrayItems = z.object({ type: z.literal('string').nullish(), enum: plainEnum.nullish(), oneOf: enumOptions.nullish(), anyOf: enumOptions.nullish() }).strict()
  .refine(items => [items.enum, items.oneOf, items.anyOf].filter(value => value !== null && value !== undefined).length === 1, 'Array items declare their choices exactly once');
const arrayField = z.object({ type: z.literal('array'), ...display, minItems: z.number().int().min(0).max(16).nullish(), maxItems: z.number().int().min(0).max(16).nullish(), items: arrayItems, default: z.array(boundedText).max(16).nullish() }).strict();
export const inputFieldSchema = z.discriminatedUnion('type', [stringField, z.object({ type: z.literal('number'), ...numberFields }).strict(), z.object({ type: z.literal('integer'), ...numberFields }).strict(), z.object({ type: z.literal('boolean'), ...display, default: z.boolean().nullish() }).strict(), arrayField]);
const fieldName = z.string().min(1).max(80).refine(value => !['__proto__', 'constructor', 'prototype'].includes(value));
export const requestedInputSchema = z.object({ type: z.literal('object'), ...display, properties: z.record(fieldName, inputFieldSchema).refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 16), required: z.array(fieldName).max(16).nullish() }).strict().superRefine((schema, ctx) => {
    const required = schema.required ?? [];
    if (new Set(required).size !== required.length || required.some(name => !Object.hasOwn(schema.properties, name)))
        ctx.addIssue({ code: 'custom', message: 'Required fields must be unique offered properties' });
    for (const [name, field] of Object.entries(schema.properties)) {
        if (field.type === 'string' && ((field.minLength ?? 0) > (field.maxLength ?? 2000) || field.enum && new Set(field.enum).size !== field.enum.length))
            ctx.addIssue({ code: 'custom', message: 'Inconsistent field constraints', path: ['properties', name] });
        // A field names its choices once: `enum`, `oneOf` and `anyOf` together would offer the
        // reader two different sets, and no answer could satisfy both.
        if (field.type === 'string' && [field.enum, field.oneOf, field.anyOf].filter(value => value !== null && value !== undefined).length > 1)
            ctx.addIssue({ code: 'custom', message: 'A field declares its choices once', path: ['properties', name] });
        if (field.type === 'array' && field.minItems != null && field.maxItems != null && field.minItems > field.maxItems)
            ctx.addIssue({ code: 'custom', message: 'Inconsistent field constraints', path: ['properties', name] });
        if (field.type === 'number' || field.type === 'integer') {
            if (field.minimum != null && field.maximum != null && field.minimum > field.maximum)
                ctx.addIssue({ code: 'custom', message: 'Inconsistent field constraints', path: ['properties', name] });
        }
        if (field.default != null && fieldError(field, field.default))
            ctx.addIssue({ code: 'custom', message: 'Default violates field constraints', path: ['properties', name, 'default'] });
    }
});
export type InputField = z.infer<typeof inputFieldSchema>;
export type RequestedInput = z.infer<typeof requestedInputSchema>;
const contentWithinBudget=(value:Record<string,unknown>)=>new TextEncoder().encode(JSON.stringify(value)).byteLength<=48000;
export const inputContentSchema = z.record(fieldName, z.union([boundedText, z.number().finite(), z.boolean(), z.array(boundedText).max(16)])).refine(value => Object.keys(value).length <= 16&&contentWithinBudget(value));
export type InputContent = z.infer<typeof inputContentSchema>;
/** The choices a select field offers, whichever spelling the Agent used: a titled list, or a
 * plain one without titles. */
export function fieldChoices(field: Extract<InputField, { type: 'string' | 'array' }>): ReadonlyArray<{ const: string; title?: string | null | undefined; description?: string | null | undefined }> | undefined {
    if (field.type === 'array') {
        const titled = field.items.oneOf ?? field.items.anyOf;
        if (titled) return titled;
        return field.items.enum ? field.items.enum.map(item => ({ const: item })) : undefined;
    }
    return field.oneOf ?? field.anyOf ?? undefined;
}
function fieldError(field: InputField, value: unknown): string | undefined {
    if (field.type === 'string') {
        if (typeof value !== 'string')
            return '请输入文本';
        const size = Array.from(value).length;
        if (size < (field.minLength ?? 0) || size > (field.maxLength ?? 2000))
            return `长度须为 ${field.minLength ?? 0}–${field.maxLength ?? 2000} 个字符`;
        if (field.enum && !field.enum.includes(value))
            return '请选择请求提供的选项';
        const choices = fieldChoices(field);
        if (choices && !choices.some(choice => choice.const === value))
            return '请选择请求提供的选项';
    }
    else if (field.type === 'boolean') {
        if (typeof value !== 'boolean')
            return '请选择是或否';
    }
    else if (field.type === 'array') {
        if (!Array.isArray(value) || value.length > 16 || !value.every(item => typeof item === 'string'))
            return '请选择请求提供的选项';
        if (field.minItems != null && value.length < field.minItems)
            return `至少选择 ${field.minItems} 项`;
        if (field.maxItems != null && value.length > field.maxItems)
            return `最多选择 ${field.maxItems} 项`;
        if (new Set(value).size !== value.length)
            return '选项不能重复';
        const choices = fieldChoices(field);
        if (choices && !value.every(item => choices.some(choice => choice.const === item)))
            return '请选择请求提供的选项';
    }
    else {
        if (typeof value !== 'number' || !Number.isFinite(value))
            return '请输入有限数值';
        if (field.type === 'integer' && !Number.isInteger(value))
            return '请输入整数';
        if (field.minimum != null && value < field.minimum || field.maximum != null && value > field.maximum)
            return '数值超出请求范围';
    }
}
/** Same bounded constraints in the browser, command admission, and live dispatch. */
export function validateInputContent(schema: RequestedInput, content: InputContent): Record<string, string> {
    const errors: Record<string, string> = Object.create(null);
    if(!contentWithinBudget(content))errors['']='表单信息超过 48,000 字节，请缩短内容';
    for (const name of Object.keys(content))
        if (!Object.hasOwn(schema.properties, name))
            errors[name] = '请求没有提供此字段';
    for (const [name, field] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(content, name)) {
            if (schema.required?.includes(name))
                errors[name] = '此字段为必填';
            continue;
        }
        const error = fieldError(field, content[name]);
        if (error)
            errors[name] = error;
    }
    return errors;
}
export const nativeInputRequestSchema = z.object({ mode: z.literal('form'), sessionId: z.string().max(500), toolCallId: z.string().max(200).nullish(), message: z.string().min(1).max(500), requestedSchema: requestedInputSchema, _meta: metadata }).strict();
export const structuredInputSchema = permissionSchema.omit({ options: true, selectedOptionId: true }).extend({ kind: z.literal('structured'), source: z.object({ method: z.literal('elicitation/create'), providerId: z.string().max(200), toolCallId: z.string().max(200).optional() }).strict(), requestedSchema: requestedInputSchema, selectedAction: z.enum(['accept', 'decline', 'cancel']).optional() }).strict();
export const structuredInputFactSchema = z.object({ principal: z.string(), interaction: structuredInputSchema }).strict();
export const inputSubmissionSchema = z.discriminatedUnion('action', [z.object({ action: z.literal('accept'), content: inputContentSchema }).strict(), z.object({ action: z.literal('decline') }).strict(), z.object({ action: z.literal('cancel') }).strict()]);
export const submitInputSchema = z.discriminatedUnion('action', [z.object({ interactionId: z.uuid(), action: z.literal('accept'), content: inputContentSchema }).strict(), z.object({ interactionId: z.uuid(), action: z.literal('decline') }).strict(), z.object({ interactionId: z.uuid(), action: z.literal('cancel') }).strict()]);
export type StructuredInput = z.infer<typeof structuredInputSchema>;
export type InputSubmission = z.infer<typeof inputSubmissionSchema>;
export const inputDiagnosticSchema = z.object({ id: z.uuid(), sessionId: z.uuid(), runId: z.uuid(), turnId: z.uuid(), hostEpoch: z.uuid(), generation: z.number().int().positive(), code: z.literal('INPUT_UNSUPPORTED'), message: z.literal('此 Agent 请求超出当前工作表单能力；认证、URL 或未知字段约束未启用。') }).strict();
export const inputDiagnosticFactSchema = z.object({ principal: z.string(), diagnostic: inputDiagnosticSchema }).strict();
export type InputDiagnostic = z.infer<typeof inputDiagnosticSchema>;
