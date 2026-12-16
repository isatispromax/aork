# Negotiated Run input and settings

The selected external ACP Agent owns model, mode and configuration choices. A ready Run exposes `negotiated` in the authorized `sessions.overview` / `sessions.detail` snapshot, with a revision, prompt capabilities, optional modes and bounded select/boolean `configOptions`. Model selectors are Agent options with category `model`; Aork does not call an unnegotiated legacy model extension or invent common Claude/Codex model IDs. Missing optional capabilities are false. Opaque ACP metadata and native authentication details are omitted.

## Offer choices before the first Run

The new-Session surface has no Run to ask, so it offers what the type last negotiated. Sessions keeps that itself: when a Run's projection becomes `ready`, and on each later update of its `negotiated` state, the Sessions owner records `{ providerId, adapterVersion, negotiated }` per Agent type in its own Plugin state (the same transaction as the projection; the type's latest Run wins, and a Host restart keeps it). `GET /api/queries/sessions.agentOptions` returns the records of the registered types as `{ options: [...] }`; it reads state only and never probes or launches an adapter. The reader offers a record only while `agents.overview` shows the type as `available` at that same `adapterVersion` — a kept record of another adapter version is not offered, since the choices may have changed with it — and otherwise falls back to the tab's own `aork.agentOptions:*` cache. The previous Run supplies the list of choices. A type that has never had a ready Run offers nothing. Opening the picker does not start an Agent.

A draft with no permission preference shows `Agent 默认`. Choosing that entry clears the preference. Only an explicit permission edit changes the saved preference for this Agent type in the tab. Changing a model does not copy the current Run's permissions into future drafts. Before sending the first message, the composer applies the model and other supported options, then confirms the requested permission against the resulting Run. It prefers a select option with category `mode` and uses legacy `modes` when that selector is absent. If the permission is unavailable or the Agent returns a different mode, the message stays unsent. Use `编辑消息` to take it back and change the permission. The confirmed configuration revision accompanies the first send.

## Change the current Run

`sessions.configureRun` is an authenticated, CSRF/Origin/graph protected durable command:

```json
{
  "runId": "<current Run UUID>",
  "generation": 1,
  "expectedRevision": 1,
  "change": { "kind": "option", "configId": "<Agent option ID>", "value": "<Agent value ID>" }
}
```

Modes use `{"kind":"mode","modeId":"<Agent mode ID>"}`. For boolean options, the native ACP request includes a boolean `value` and `type:"boolean"`. IDs and values must belong to the current Run snapshot. The standard composer explicitly opts into live changes with `duringTurn: true`. The live request may run after the prompt has started, including while the Agent generates its response. Prompt reservation, cancellation, stale generation or revision, and another pending configuration block admission. Callers that omit `duringTurn` require an idle Run.

The receipt records an accepted intent, its original `expectedRevision` and a monotonic Run-local operation `sequence`, not successful configuration. Runtime rechecks the accepted revision, current Run/generation/epoch, live connection and option membership inside the transaction that commits dispatching, immediately before `session/set_config_option` / `session/set_mode`, then publishes applied only on a definitive native response. Returned option sets and `config_option_update` / `current_mode_update` notifications advance the Run revision. A definitive native RPC rejection is failed with a code-only reason. Uncertain transport, a five-second timeout, invalid Agent state or persistence failure stops the affected managed execution; no configuration is automatically resent. Restart reports attempted configuration as delivery_unknown and keeps the Workspace blocked until execution is verified by the existing lifecycle/maintenance rules.

Each accepted Turn saves its full configuration/capability snapshot and immutable `configurationRun` provenance. The snapshot records the settings at acceptance, including when a later live change takes effect during that Turn. Queue promotion waits for an in-flight configuration result. Both queue promotion and the final pending-to-attempting transaction recheck the current Run, generation/epoch, complete captured configuration, busy state, content bounds and capabilities. A confirmed change causes incompatible retained input to fail visibly with its original text still available. A definitive rejection with the same effective configuration lets the queue proceed. Explicit queue continuation may select a new Run and still requires compatible captured settings, even if a revision counter happens to match.

## Complete negotiated-state boundary

The 16,000-byte normalized-state limit covers the complete composition: revision, prompt capabilities, retained mode choices/current mode ID and new configuration options. Initial setup and both native notification/RPC-result publication sites validate the final complete object before writing a Row or Fact. Checking updated options alone cannot authorize appending retained modes afterward. Mode-ID growth is subject to the same complete check. Unsupported oversized state is rejected as a whole; it is not silently trimmed, and no global event/detail budget is enlarged.

An invalid native notification stops only its owned Run through managed cleanup, retaining the last valid negotiated snapshot. If an already attempted configuration RPC returns an unusable complete state, the operation remains `delivery_unknown` rather than claiming applied or a definite native rejection: usable native configuration cannot be confirmed. The Run stops, the original accepted command receipt remains idempotent, and no native change is automatically resent. Other Workspaces and already-ready Runs remain usable. `tests/negotiated-state-bounds.test.ts` proves option-update, successful option-RPC, mode-update and successful mode-RPC boundaries through real Host/Agent processes, unrelated durable Workspace writes, sibling Run prompts and restart/retry wire counts.

## Upload and attach Workspace content

Upload through the existing Files panel **before starting the Run**, then choose the authorized file in the input options. Run ownership prevents ordinary Workspace uploads and writes while the Claim is held; attaching existing content does not create a new writer or bypass that lock. The picker lists root files and offers bounded filename search for nested files.

`sessions.sendText` accepts optional `attachments:[{"path":"relative/file.txt","kind":"text"}]` alongside `sessionId` and `text`. Browser callbacks confer no authority. Sessions reads each file through the installed Workspace file service, which verifies directory identity, authorization, canonical scope and symlink rejection. Accepted bytes are copied into a durable input snapshot before the receipt; dispatch never rereads a mutable browser path. Receipts/events expose relative path, kind, byte size and SHA-256, without embedded bytes or native file URIs.

Only negotiated content is encoded:

| Kind | Required capability | Native block |
| --- | --- | --- |
| UTF-8 text without NUL | `embeddedContext` | `resource` with copied `text/plain` content |
| PNG/JPEG signature | `image` | `image` with copied base64 and detected MIME |
| WAV/MP3 signature | `audio` | `audio` with copied base64 and detected MIME |

Text-only Agents retain text prompts; this slice does not offer mutable `resource_link` attachments. Format signatures determine the encoding, not whether an image/audio decoder can render arbitrary content. Unsupported kinds/capabilities, missing files, escaped paths, symlinks, oversized content and invalid UTF-8/media signatures return bounded visible errors before acceptance. Limits are four attachments, 128 KiB per file, 256 KiB raw input total, 512 KiB serialized ACP content and 8,000 serialized attachment-metadata bytes, under the existing 1 MiB ACP frame limit. Text prompt limits remain 16,000 UTF-8 bytes / 24,000 serialized bytes. Unknown usage/cost remains unknown.

After accepted ticket16, ACP `initialize` declares `clientCapabilities:{elicitation:{form:{}}}` for the installed, validated native form handler. Existing Workspace Files and the local Runner still do not implement authorized ACP `fs/*` or `terminal/*` handlers, so those services remain undeclared. Their presence alone cannot advertise protocol callbacks. This ticket does not require all optional ACP capabilities.

## Compose or replace the input UI

The default composer uses the selected `aork.sessions.input-options@1` view and ordered `aork.sessions.input-extensions@1` contributions. An independently packaged replacement composer can compose the same providers through public SDK runtime calls:

```tsx
import { SESSION_INPUT_OPTIONS, SESSION_INPUT_EXTENSIONS } from '@aork/contracts/input';
import type { SessionInputContext } from '@aork/contracts/input';

const input: SessionInputContext = {
  version: 1, sessionId, attachments, disabled,
  onAttachmentsChange: setAttachments,
};
return <>
  {runtime.renderView(SESSION_INPUT_OPTIONS, input)}
  {runtime.renderExtensions(SESSION_INPUT_EXTENSIONS, input)}
</>;
```

`UiRuntime.renderView` / `renderExtensions` carry an optional generic context; the business type belongs to the contracts package. Views receive it as `ViewProps.context`, validate its version/shape and diagnose missing context. A creation surface (the new-Session Hero) has no Session yet: it passes `workspaceId` and leaves `sessionId` unset, and input extensions must render without one. The same surfaces draft the next Run's tools through the `aork.tools.selection@1` view with a draft context `{ version: 1, draft: true, value: ToolRef[], disabled, onChange(refs) }`; that view lists the public `tools.catalog` only, and the drafted refs are submitted through `sessions.create` rather than written to a Session selection. The composer owns text, attachment drafts and original command identity, including uncertain retries. A known no-acceptance rejection, including actual `WORKSPACE_FILE_CHANGED`, releases uncertainty on either the initial attempt or an original retry while retaining an editable draft. Transport/storage ambiguity retains the same command payload and identity; accepted receipts win before new file validation. The SDK and Host hold no Session draft store. Input options observe Sessions-owned snapshots and events. A local accepted-operation latch clears only for that operation’s authoritative terminal state, a strictly higher configuration operation sequence, or a newer Run generation. Delayed prior-operation facts cannot rewind the projection, and an unrelated global event cursor is not completion proof. Configuration uses public commands and authenticated snapshots; the view never reaches ACP processes or credentials. Agent/Profile/Plugin administration remains in Settings and no standalone artifact/customization navigation is added.

## Bounded timeline and complete original input

The timeline retains the existing 900,000-byte JSON budget. If the normal view exceeds it, the read-only projection omits large per-Turn configuration/attachment collections and sets `detailsOmitted:true`, with small `configurationRevision` / `attachmentCount` summaries where applicable. This does not rewrite the accepted Turn, configuration, user text or privately copied file content.

Every active and queued Turn keeps its identity, dispatch Run/generation, acceptance order and removal/cancellation eligibility in both the resource and owner snapshot. Every actionable original user message remains discoverable, including when active Agent chunks have pushed it beyond the recent-message window. When needed, user previews are limited to 512 serialized JSON bytes at codepoint boundaries and explicitly carry `truncated:true`. The response sets `truncated:true` for omitted details, shortened previews or omitted history. Further byte trimming removes nonactionable history and tool reports; it never shifts active/queued identities out of the response.

Any UI provider can expand the original accepted input through the public `SESSION_TURN_DETAIL` (`sessions.turn`) resource or snapshot with `{turnId}` and parse `turnDetailSchema` from `@aork/contracts/session`. It returns `{sessionId,turn,input}`: current Turn status plus the complete immutable accepted configuration, original user text and attachment references. Identity is resolved through the Turn's saved Session owner, not a caller-supplied Session or native context. The interface is authenticated, strict about parameters and bounded to 64 KiB. It never exposes the private copied file bytes, base64 or native ACP file URIs. Removal/archive is not content deletion.

Default Messages and queue rows show the available message text and mark shortened previews. The complete record stays in Sessions storage and the authenticated resource remains read-only. The independently installed test UI exercises the same public resource and schema.

The public large-queue proof uses 100 choices and an accepted configuration of 15,992 bytes (16,000-byte bound), attachment metadata of 7,985 bytes (8,000-byte bound), original text up to 15,999 UTF-8 bytes or 23,993 serialized bytes, and the supported one-active-plus-100-queued state. All 101 identities/order remain visible; full detail remains below 64 KiB. It also verifies actual native delivery of the original copied attachment after the mutable file changes, authorization, removal, restart/no-replay, independent UI expansion and the 390 px view. See `tests/large-input-timeline.test.ts` and `tests/browser/large-input-timeline.spec.ts`.

## Local acceptance

`tests/negotiated-input.test.ts` starts real Host processes, prebuilt Plugins, SQLite, HTTP and managed external ACP processes. Two Agents negotiate different choices; exact initialize/config/prompt wire files prove configuration, immutable UTF-8/image/audio encoding, native boolean shape, unsupported/oversized/format failures, Profile isolation, authoritative updates and crash/no-resend behavior. `tests/browser/negotiated-input.spec.ts` proves actual pre-start UI upload, active-Claim upload refusal, capability-driven controls — run-option chips that apply values through their `menuitemradio` menus and an `aria-pressed` boolean toggle, and the ＋「添加上下文」panel with its attachment-kind radios and Workspace file list —, the local latch that keeps those chips disabled from an accepted configuration until a newer owner observation arrives (a superseding tab or a delayed preacceptance snapshot cannot release it early), visible unsupported-format rejection with the retained editable draft and its removable attachment chip, 390 px layout and independently installed composer/extension reuse with uncertain HTTP delivery, refresh and identical command retry. Only the external Agent/fault boundary is controlled.

Pins: macOS, Node 24.22.3, pnpm 10.30.2, ACP SDK 2.7.0 stable v1, Aork SDK 0.1.0, Playwright 1.58.2, Vitest 4.0.18. These proofs do not replace real Provider 20/21 or Linux/remote acceptance, optional fs/terminal services, MCP tools or native recovery.

Review-repair proofs additionally live in `tests/negotiated-dispatch.test.ts`: a native notification between Runtime intent acceptance and actual initiation, a queued input whose Agent settings change before promotion, a configuration command whose expected revision becomes stale, and a successor Run whose revision counter matches but effective mode differs. Browser proofs include superseding cross-tab operations, a delayed real preacceptance snapshot, and an actual concurrently rewritten file returning `WORKSPACE_FILE_CHANGED` after an uncertain first request. The final native dispatch guard was negative-controlled: removing only that guard reproduced wrong-mode execution; restoring it prevented native dispatch. This enforces the Host’s durably known state; an Agent can independently change its native state before its notification reaches the Host.

After composing accepted tickets 13/14/15, the local regression completed 80 Host tests across eight files and 27 browser tests across five files. The combined permission/configuration case verifies that the offered permission can still be answered, configuration changes are refused during the active Turn, and an Agent mode notification fences queued input with the original snapshot rather than sending it under changed settings. Fresh independent review of the repaired final pin remains required before ticket closure.

The timeline-budget repair gate completed 67 affected Host tests across eight files and 29 browser tests across six files, including the new maximum-budget and independent-detail cases. Runtime initiation/permission code and persistence migrations remain unchanged by this repair. One existing external-mode race test now checks public configuration/dispatch event order, distinguishing a notification in transit from a revision durably known before initiation.

The final aggregate-state repair gate, after composing accepted ticket16, completed 98 Host tests across eleven files and 36 browser tests across seven files. It includes a combined native permission/form response writer case with configuration admission blocked during the active Turn and old-config queued input fenced after the Agent changes mode. No global storage/event limits were raised, and no oversized negotiated object is published.
