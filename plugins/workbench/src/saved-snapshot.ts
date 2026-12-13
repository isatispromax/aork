import { useEffect, useState } from 'react';
import type { UiRuntime } from '@aork/sdk/client';

export function useSaved<T>(runtime: UiRuntime, name: string, parse: (value: unknown) => T, parameters: Record<string, string> = {}) {
    const [state, setState] = useState<{ key: string; value: T | undefined; error: string }>();
    const key = JSON.stringify([name, parameters]);
    useEffect(() => {
        let live = true;
        const stop = runtime.observeSnapshot<unknown>(name, JSON.parse(key)[1], {
            next(data) {
                if (live) setState({ key, value: parse(data), error: '' });
            },
            error(failure) {
                if (live) setState(previous => ({ key, value: previous?.key === key ? previous.value : undefined, error: failure.message }));
            },
        }, { owners: [name.split('.')[0]!] });
        return () => { live = false; void stop(); };
    }, [runtime, name, key, parse]);
    return state?.key === key ? state : { value: undefined, error: '' };
}
