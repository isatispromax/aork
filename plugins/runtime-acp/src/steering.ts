import * as acp from '@agentclientprotocol/sdk';
import { isCodeBuddyProvider } from '@aork/contracts/agent';
import type { RuntimeTurnFact, SteerInput } from '@aork/contracts/runtime';

export type SteeringProtocol = 'standard' | 'codebuddy';
export type SteeringResult = Pick<Extract<RuntimeTurnFact, { kind: 'steer' }>, 'outcome' | 'reason'>;

/** Claude and Codex opt in on the initialize response. CodeBuddy's v2 CLI has
 * its own session/steer extension since 2.134.0 and no steering capability. */
export function steeringProtocol(providerId: string, version: string, meta?: Record<string, unknown> | null): SteeringProtocol | undefined {
    const steering = meta?.steering;
    if (steering && typeof steering === 'object' && 'supported' in steering && steering.supported === true) return 'standard';
    const codeBuddy = isCodeBuddyProvider(providerId) && /^2\.(\d+)\.\d+(?:\+.*)?$/.exec(version);
    if (codeBuddy && Number(codeBuddy[1]) >= 134) return 'codebuddy';
}

export const unconfirmedSteer: SteeringResult = {
    outcome: 'delivery_unknown',
    reason: '引导消息的送达结果未确认，不会自动重发。',
};

/** No retries here. A late reply, disconnect, or an older adapter starting
 * a detached turn must never cause the same input to be submitted again. */
export async function requestSteer(agent: acp.ClientContext, protocol: SteeringProtocol, sessionId: string,
    guide: Pick<SteerInput, 'guideId' | 'content'>): Promise<SteeringResult> {
    const options = { cancellationSignal: AbortSignal.timeout(10_000), stopWaitingOnCancel: true };
    try {
        if (protocol === 'codebuddy') {
            const result = await agent.request('session/steer', {
                sessionId, contentBlocks: guide.content, clientUserMessageId: guide.guideId,
            }, options);
            if (result && typeof result === 'object' && 'steered' in result) {
                if (result.steered === true) return { outcome: 'injected' };
                if (result.steered === false) {
                    if ('reason' in result && result.reason === 'idle') return { outcome: 'promptRequired' };
                    return { outcome: 'failed', reason: 'CodeBuddy 未接受本次引导。' };
                }
            }
        } else {
            const result = await agent.request('_session/steering', {
                sessionId, prompt: guide.content,
                // Without this opt-in a race with end_turn can start a detached native prompt.
                _meta: { steering: { idleBehavior: 'promptRequired' } },
            }, options);
            if (result && typeof result === 'object' && 'outcome' in result) {
                if (result.outcome === 'injected') return { outcome: 'injected' };
                if (result.outcome === 'promptRequired' && 'reason' in result && result.reason === 'noRunningTurn') {
                    return { outcome: 'promptRequired' };
                }
            }
        }
    } catch (error) {
        // RequestError.message and .data may contain credentials or private content.
        if (error instanceof acp.RequestError && error.code !== -32800 && !options.cancellationSignal.aborted) {
            return { outcome: 'failed', reason: `Agent 拒绝了本次引导（错误码 ${error.code}）。` };
        }
    }
    return unconfirmedSteer;
}
