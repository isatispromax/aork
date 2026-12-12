# Native resume

A Session's next Run continues an earlier Run's native session when the Agent can reopen it. The composer calls `sessions.startRun({sessionId})` when the reader chooses **重新连接 Agent** or sends a message from an ended Run. The same command handles both entry points.

## What is decided where

| Owner | Decides |
| --- | --- |
| Sessions | Whether the Session has an earlier Run with a native binding, and which Run that is. It passes only that Run's ID. |
| Runtime | Reads the saved native ID, attempts continuation, and reports the outcome on the Run. |

- `sessions.startRun` passes `{sourceRunId}`, naming the Session's latest Run with `nativeBound`. Every earlier Run must be `stopped`; an `unknown` Run still blocks the Workspace until its stop is verified. The Sessions owner never reads the native ID.
- `acceptStart` checks the source in the admission transaction: the same Session, principal and Workspace, `stopped`, with a saved native session.
- Runtime calls `session/load` when the Agent advertises `loadSession`. When the Agent advertises only `sessionCapabilities.resume`, Runtime uses `session/resume`. Both requests use the saved session ID. Runtime discards session updates and cancels permission and form requests received during continuation setup. A `-32000` response uses the existing path of authenticating once and retrying. [ACP v1 session setup](https://agentclientprotocol.com/protocol/v1/session-setup)
- The Run uses `session/new` to open a fresh native session when the Agent advertises neither capability or returns a definitive JSON-RPC rejection other than `-32000`. A lost connection or a sign-in request that persists after the retry stops the Run.
- The ready Run reports `nativeResume`: `{kind:'resumed', sourceRunId}`, or `{kind:'fallback', sourceRunId, reason:'load-unsupported' | 'load-failed'}`. Browser projections omit the native ID and the continuity marker `nativeRecoveredFrom`, which stays with the Session owner.

Runtime uses the Agent's response to decide whether continuation succeeded.

## Carried history

A Run whose native context does not already contain the Session's earlier work carries recent conversation with its first dispatched prompt. This is the rule already used for forks (`carriedTranscriptForRun`): walk the Run's native continuity, and when the latest completed Turn is not on a natively continuous Run and the Session has a completed Turn, prefix the transcript of the Session's completed Turns to the prompt as `transcript + "\n\nNew user message:\n" + input`.

The transcript is the one forks use: newest first within 64 KiB and 300 message chunks, user and Agent text only — no thoughts, tool reports or attachments. The saved input, its attachments and the timeline's user message are unchanged. Once a Turn completes on the fresh native context the Agent holds that history itself and nothing further is carried.

A new Session has no earlier Turns to carry. A resumed Run uses the same lineage check, and can still carry earlier history when it resumes a fallback that has yet to complete a Turn. A fork's own Run follows the fork rules.

## Queued input

Ending a Run pauses its queue. Starting the next Run clears an empty pause so new input can dispatch when the Agent is ready. When there are pending messages, the reader can reconnect first and select **继续队列** once the new Run is ready. A queued input needs confirmation when its original Run falls outside the current Run's native continuity, including when a later connection resumes a native session created by an earlier fallback.

Each queued input retains the settings it was accepted with. When continuing on another Run, the Session owner uses the current Run's revision for dispatch and Runtime checks that the original settings still match. If settings differ, the attempted input is marked failed with its original content retained, and any remaining queue stays paused.

## What does not change

- No idle release. A ready Run stays until the reader ends it or the Host stops.
- No automatic resend. An interrupted or uncertain Turn stays so; only never-dispatched queued input continues, and only through `continueQueue`.
- The handoff command is unchanged. It creates a linked new Session carrying only what the reader selects.

## Storage

The `sessions.nativeHistory` reads and the code that used the native-history tables are gone. Migration 7, which created those two tables, stays declared unchanged: rewriting it would make every existing data directory fail its checksum check for the sake of tables nothing uses. A data directory therefore keeps starting, with the two tables left in place and unused.

This departs from how ADR-0005 and ADR-0006 treated removed state (rewrite the declaration, rebuild the data directory). Rewriting would have taken a running instance down as a side effect of a change that only retires a command nobody could use.

A profile that still selects `aork.sessions.recovery@1` or `aork.sessions.native-history@1` reports `UI_CONTRACT_INCOMPATIBLE` on every start until `pnpm aork profile apply` drops those selections; nothing else depends on them.

## Verification boundary

`tests/native-resume.test.ts` drives a controlled external ACP peer through real Hosts and exercises both continuation methods, fallback with carried history, lost connections, sign-in retry, setup activity, stop verification, and queued input. The browser suite covers reconnecting an ended Run and continuing its queue. These checks use a controlled Agent and a local Host.
