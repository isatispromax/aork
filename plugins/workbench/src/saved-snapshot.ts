import { useEffect, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';

export function useSaved<T>(runtime: UiRuntime, name: string, parse: (value: unknown) => T, parameters: Record<string, string> = {}, options?: {
    enabled?: boolean;
    eventTypes?: readonly string[];
}) {
    const [state, setState] = useState<{ key: string; value: T | undefined; error: string }>();
    const key = JSON.stringify([name, parameters]);
    const enabled = options?.enabled ?? true;
    const eventTypes = options?.eventTypes;
    useEffect(() => {
        if (!enabled) return;
        let live = true;
        const stop = runtime.observeSnapshot<unknown>(name, JSON.parse(key)[1], {
            next(data) {
                if (live) setState({ key, value: parse(data), error: '' });
            },
            error(failure) {
                if (live) setState(previous => ({ key, value: previous?.key === key ? previous.value : undefined, error: failure.message }));
            },
        }, { owners: [name.split('.')[0]!], ...(eventTypes ? { eventTypes } : {}) });
        return () => { live = false; void stop(); };
    }, [runtime, name, key, parse, enabled, eventTypes]);
    return enabled && state?.key === key ? state : { value: undefined, error: '' };
}
