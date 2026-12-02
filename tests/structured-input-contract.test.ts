import { expect, test } from 'vitest';
import { fieldChoices, requestedInputSchema, validateInputContent } from '@aork/contracts/structured-input';

const choices = [
  { const: 'chip', title: '芯片菜单', description: '工具栏里一个芯片' },
  { const: 'tabs', title: '标签页' },
];

test('a titled single choice is accepted and read whichever spelling the Agent used', () => {
  for (const key of ['oneOf', 'anyOf'] as const) {
    const schema = requestedInputSchema.parse({
      type: 'object',
      properties: { mode: { type: 'string', title: '方式', [key]: choices } },
      required: ['mode'],
    });
    const field = schema.properties.mode!;
    expect(fieldChoices(field as never)).toEqual(choices);
    expect(validateInputContent(schema, { mode: 'chip' })).toEqual({});
    expect(validateInputContent(schema, { mode: 'tabs' })).toEqual({});
    expect(validateInputContent(schema, { mode: 'invented' }).mode).toBeTruthy();
    expect(validateInputContent(schema, { mode: 7 }).mode).toBeTruthy();
  }
});

test('a multi-choice field answers with the chosen constants and honours its bounds', () => {
  const schema = requestedInputSchema.parse({
    type: 'object',
    properties: {
      tags: { type: 'array', title: '标签', minItems: 1, maxItems: 2, items: { anyOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] } },
      plain: { type: 'array', title: '朴素', items: { type: 'string', enum: ['x', 'y'] } },
    },
    required: ['tags'],
  });
  const field = schema.properties.tags!;
  expect(fieldChoices(field as never)).toEqual([{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }]);
  expect(validateInputContent(schema, { tags: ['a'], plain: ['x'] })).toEqual({});
  expect(validateInputContent(schema, { tags: ['a', 'b'] })).toEqual({});
  // Too few, too many, a repeat, an unknown constant and a wrong type are all refused.
  expect(validateInputContent(schema, { tags: [] }).tags).toContain('至少选择');
  expect(validateInputContent(schema, { tags: ['a', 'b', 'a'] }).tags).toBeTruthy();
  expect(validateInputContent(schema, { tags: ['c'] }).tags).toBeTruthy();
  expect(validateInputContent(schema, { tags: 'a' as never }).tags).toBeTruthy();
  // A plain enum list reads as choices too.
  expect(fieldChoices(schema.properties.plain as never)).toEqual([{ const: 'x' }, { const: 'y' }]);
});

test('option-level _meta and unknown option keys are accepted, and only const, title and description survive', () => {
  const schema = requestedInputSchema.parse({
    type: 'object',
    properties: {
      mode: { type: 'string', title: '方式', oneOf: [
        { const: 'chip', title: '芯片菜单', description: '工具栏里一个芯片', _meta: { preview: '一个预览' }, order: 2, ui: { widget: 'chip' } },
        { const: 'tabs', title: '标签页', _meta: null },
      ] },
    },
  });
  const field = schema.properties.mode!;
  if (field.type !== 'string') throw new Error('unreachable');
  expect(field.oneOf).toEqual([{ const: 'chip', title: '芯片菜单', description: '工具栏里一个芯片' }, { const: 'tabs', title: '标签页' }]);
  expect(fieldChoices(field)).toEqual([{ const: 'chip', title: '芯片菜单', description: '工具栏里一个芯片' }, { const: 'tabs', title: '标签页' }]);
  expect(validateInputContent(schema, { mode: 'chip' })).toEqual({});
});

test('a field that names its choices twice, or an array without choices, is refused at admission', () => {
  const ambiguous = requestedInputSchema.safeParse({
    type: 'object',
    properties: { mode: { type: 'string', enum: ['a'], oneOf: [{ const: 'b', title: 'B' }] } },
  });
  expect(ambiguous.success).toBe(false);
  const unanswerable = requestedInputSchema.safeParse({
    type: 'object',
    properties: { mode: { type: 'string', enum: ['a'], anyOf: [{ const: 'b', title: 'B' }] } },
  });
  expect(unanswerable.success).toBe(false);
  const withoutChoices = requestedInputSchema.safeParse({
    type: 'object',
    properties: { tags: { type: 'array', items: { type: 'string' } } },
  });
  expect(withoutChoices.success).toBe(false);
  // Two choice lists under the same array are refused as well.
  const twice = requestedInputSchema.safeParse({
    type: 'object',
    properties: { tags: { type: 'array', items: { enum: ['a'], oneOf: [{ const: 'b', title: 'B' }] } } },
  });
  expect(twice.success).toBe(false);
});

test('repeated constants and too many options are refused', () => {
  const repeated = requestedInputSchema.safeParse({
    type: 'object',
    properties: { mode: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'a', title: 'Again' }] } },
  });
  expect(repeated.success).toBe(false);
  const many = requestedInputSchema.safeParse({
    type: 'object',
    properties: { mode: { type: 'string', oneOf: Array.from({ length: 17 }, (_, index) => ({ const: `v${index}`, title: `V${index}` })) } },
  });
  expect(many.success).toBe(false);
});
