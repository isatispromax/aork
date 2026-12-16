import { useCallback, useEffect, useRef, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';
import { interactionTargetSchema } from '@aork/contracts/interaction';
import { sessionsProjectionSchema } from '@aork/contracts/session';
import type { InputDiagnostic } from '@aork/contracts/structured-input';

type SelectionKey = 'interaction' | 'input';
type RequestRecord = { id: string; sessionId: string; state: string };
type RequestHistory<T> = { interactions: T[]; diagnostics?: InputDiagnostic[]; truncated?: boolean };


function useSelection() {
    const read = () => new URLSearchParams(location.hash.slice(1));
    const [selection, setSelection] = useState(read);
    useEffect(() => {
        const update = () => setSelection(read());
        addEventListener('hashchange', update);
        return () => removeEventListener('hashchange', update);
    }, []);
    return selection;
}

function useRequestSnapshot<T, R>(
    runtime: UiRuntime,
    name: string,
    key: 'id' | 'sessionId',
    scope: string | null,
    parse: (value: T) => R,
) {
    const [snapshot, setSnapshot] = useState<{ scope: string; value: R | undefined; error?: string }>();
    useEffect(() => {
        setSnapshot(undefined);
        if (!scope) return;
        let active = true;
        const stop = runtime.observeSnapshot<T>(name, { [key]: scope }, {
            next(value) {
                if (active) setSnapshot({ scope, value: parse(value) });
            },
            error(failure) {
                if (active) setSnapshot(previous => ({
                    scope,
                    value: previous?.scope === scope ? previous.value : undefined,
                    error: failure.message,
                }));
            },
        }, { owners: ['interactions'] });
        return () => { active = false; void stop(); };
    }, [runtime, name, key, scope, parse]);
    return snapshot?.scope === scope ? snapshot : undefined;
}

/** Every request of this Session, the one the address names, and their own failures. */
export function useRequests<T extends RequestRecord>(runtime: UiRuntime, key: SelectionKey, parse: (value: unknown) => T, context?: unknown) {
    const selection = useSelection();
    const embedded = context != null;
    const target = embedded ? interactionTargetSchema.safeParse(context).data : undefined;
    const sessionId = embedded ? target?.sessionId ?? null : selection.get('session');
    const requested = embedded ? target?.requestId ?? null : sessionId ? selection.get(key) : null;
    // Stable per parse function: a new history reader every render would resubscribe after every snapshot.
    const parseHistory = useCallback((value: RequestHistory<unknown>): RequestHistory<T> => ({ ...value, interactions: value.interactions.map(parse) }), [parse]);
    const history = useRequestSnapshot(runtime, key === 'input' ? 'interactions.inputHistory' : 'interactions.history', 'sessionId', embedded ? null : sessionId, parseHistory);
    const detail = useRequestSnapshot(runtime, 'interactions.request', 'id', requested, parse);
    const detailValue = detail?.value;
    const selected = detailValue?.sessionId === sessionId && detailValue?.id === requested ? detailValue : undefined;
    const values = history?.value?.interactions.filter(item => item.sessionId === sessionId) ?? [];
    if (selected) {
        const index = values.findIndex(item => item.id === selected.id);
        if (index < 0) values.push(selected);
        // History and exact detail may arrive in either order. Once either
        // source confirms a response or closure, an older snapshot cannot reopen it.
        else if (stage(selected.state) >= stage(values[index]!.state)) values[index] = selected;
    }
    return {
        values,
        selected,
        requested,
        diagnostics: history?.value?.diagnostics ?? [],
        truncated: history?.value?.truncated === true,
        historyError: history?.error,
        actionError: requested ? detail?.error || (detailValue && !selected ? '此会话中没有这条请求。' : undefined) : history?.error,
        opening: Boolean(requested && !detailValue && !detail?.error),
    };
}
function stage(state: string) {
    if (state === 'pending') return 0;
    if (state === 'responding') return 1;
    return 2;
}

export function useRequestFocus(id: string | undefined) {
    const heading = useRef<HTMLHeadingElement>(null);
    useEffect(() => {
        if (id) heading.current?.focus();
    }, [id]);
    return heading;
}

/** The Turn the Session is on: what settled in it stays readable under the composer as a receipt. */
export function useCurrentTurn(runtime: UiRuntime): string | undefined {
    const [turn, setTurn] = useState<string>();
    const sessionId = useSelection().get('session');
    useEffect(() => {
        if (!sessionId) { setTurn(undefined); return; }
        let active = true;
        const stop = runtime.observeSnapshot<unknown>('sessions.overview', {}, {
            next(value) { if (!active) return; const parsed = sessionsProjectionSchema.safeParse(value); setTurn(parsed.success ? parsed.data.sessions.find(item => item.session.id === sessionId)?.currentTurn?.id : undefined); },
            error() { /* the receipt lines are optional; the cards themselves do not depend on this */ },
        }, { owners: ['sessions'] });
        return () => { active = false; void stop(); };
    }, [runtime, sessionId]);
    return turn;
}
