import { z } from 'zod';

export const SESSION_INPUT_OPTIONS = 'aork.sessions.input-options@1';
export const SESSION_DRAFT_ACTIONS = 'aork.sessions.draft-actions@1';
/** Inline draft actions. Replacements apply only while this draft is current.
 * Extensions receive no attachments, Session history or authority to submit to the composer. */
export interface SessionDraftContext {
  sessionId?: string;
  workspaceId?: string;
  text: string;
  disabled: boolean;
  hasAttachments: boolean;
  replaceText(next: string): void;
  /** A Session owner may provide a follow-up preference; explicit sends still take precedence. */
  setFollowupMode?(mode: 'queue' | 'guide' | undefined): void;
}
export const SESSION_INPUT_EXTENSIONS = 'aork.sessions.input-extensions@1';
export const INPUT_LIMITS = { attachments: 4, attachmentBytes: 128 * 1024, totalBytes: 256 * 1024 } as const;
const identifier = z.string().min(1).max(200);
const label = z.string().min(1).max(200);
export const configOptionSchema = z.discriminatedUnion('type', [
  z.object({ id: identifier, name: label, category: identifier.optional(), type:z.literal('select'), currentValue:identifier, options:z.array(z.object({value:identifier,name:label,group:label.optional()}).strict()).min(1).max(100) }).strict(),
  z.object({ id: identifier, name: label, category: identifier.optional(), type:z.literal('boolean'), currentValue:z.boolean() }).strict(),
]);
export const negotiatedInputSchema = z.object({
  revision:z.number().int().positive(),
  prompt:z.object({image:z.boolean(),audio:z.boolean(),embeddedContext:z.boolean(),steering:z.literal(true).optional()}).strict(),
  modes:z.object({currentModeId:identifier,availableModes:z.array(z.object({id:identifier,name:label}).strict()).min(1).max(100)}).strict().optional(),
  configOptions:z.array(configOptionSchema).max(32),
}).strict();
export type NegotiatedInput = z.infer<typeof negotiatedInputSchema>;
export const configurationChangeSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('mode'),modeId:identifier}).strict(),
  z.object({kind:z.literal('option'),configId:identifier,value:z.union([identifier,z.boolean()])}).strict(),
]);
export type ConfigurationChange=z.infer<typeof configurationChangeSchema>;
export const configureRunSchema = z.object({
  runId: z.uuid(), generation: z.number().int().positive(), expectedRevision: z.number().int().positive(),
  change: configurationChangeSchema, duringTurn: z.literal(true).optional(),
}).strict();
export type ConfigureRunInput = z.infer<typeof configureRunSchema>;
export const configurationOperationSchema=z.object({id:z.uuid(),expectedRevision:z.number().int().positive().optional(),sequence:z.number().int().positive().optional(),state:z.enum(['accepted','dispatching','applied','failed','delivery_unknown']),change:configurationChangeSchema,reason:z.string().max(500).optional()}).strict();
/** All input sources capture immutable content at acceptance. Device uploads are scoped
 * to the selected Workspace but never write into its directory. */
const attachmentKind=z.enum(['text','image','audio']);
export const fileAttachmentSchema=z.object({path:z.string().min(1).max(4096),kind:attachmentKind}).strict();
export const artifactAttachmentSchema=z.object({artifactVersionId:z.uuid(),kind:attachmentKind}).strict();
export const deviceAttachmentSchema=z.object({
  uploadedAttachmentId:z.uuid(), filename:z.string().trim().min(1).max(180).regex(/^[^/\\\u0000-\u001f\u007f]+$/u), kind:attachmentKind,
}).strict();
export const attachmentReferenceSchema=z.union([fileAttachmentSchema,artifactAttachmentSchema,deviceAttachmentSchema]);
export type AttachmentReference=z.infer<typeof attachmentReferenceSchema>;
export const attachmentSnapshotSchema=z.union([
  fileAttachmentSchema.extend({size:z.number().int().nonnegative(),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
  artifactAttachmentSchema.extend({size:z.number().int().nonnegative(),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
  deviceAttachmentSchema.extend({size:z.number().int().nonnegative(),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
]);
/** Structured target for each attachment form; views decide their own labels. */
export function attachmentTarget(attachment: AttachmentReference): { kind: 'workspace-file'; path: string } | { kind: 'artifact-version'; versionId: string } | { kind:'device-file'; id:string; filename:string } {
  if ('uploadedAttachmentId' in attachment) return { kind:'device-file', id:attachment.uploadedAttachmentId, filename:attachment.filename };
  return 'path' in attachment ? { kind: 'workspace-file', path: attachment.path } : { kind: 'artifact-version', versionId: attachment.artifactVersionId };
}
export const promptContentSchema=z.discriminatedUnion('type',[
  z.object({type:z.literal('text'),text:z.string()}).strict(),
  z.object({type:z.literal('resource'),resource:z.object({uri:z.string(),mimeType:z.string(),text:z.string()}).strict()}).strict(),
  z.object({type:z.literal('image'),data:z.string(),mimeType:z.string()}).strict(),
  z.object({type:z.literal('audio'),data:z.string(),mimeType:z.string()}).strict(),
]);
export type PromptContent=z.infer<typeof promptContentSchema>;
/** Passed by any composer to the selected input-options view and input extensions.
 * Callbacks modify that composer's draft only; the Host rechecks every command. */
export interface SessionInputContext {
  version:1;
  /** Absent on creation surfaces (the Hero): a Session does not exist yet, so those
   * surfaces carry only `workspaceId` and extensions must render without a Session. */
  sessionId?:string;
  /** The Workspace the attachments belong to; set together with `sessionId` by composers,
   * alone by creation surfaces. */
  workspaceId?:string;
  attachments:readonly AttachmentReference[];disabled:boolean;
  onAttachmentsChange(attachments:AttachmentReference[]):void;
}
