import { createContext, useContext, useRef, useState, type ReactNode } from 'react';

const MAX_SAVED_CHOICES = 1024;
type Choices = Map<string, boolean>;
const WorkDisclosureContext = createContext<{
  choices: ReadonlyMap<string, boolean>;
  save(key: string, open: boolean): void;
} | null>(null);

function readChoices(storageKey: string): Choices {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (Array.isArray(saved)) {
      return new Map(saved.slice(-MAX_SAVED_CHOICES).filter((entry): entry is [string, boolean] =>
        Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'boolean'));
    }
  } catch { /* The transcript can still use its default disclosure state. */ }
  return new Map();
}

function withChoice(choices: ReadonlyMap<string, boolean>, key: string, open: boolean): Choices {
  const next = new Map(choices);
  next.delete(key);
  next.set(key, open);
  return next;
}

export function WorkDisclosures({ identity, sessionId, children }: {
  identity: string;
  sessionId: string | null;
  children: ReactNode;
}) {
  const storageKey = `aork.work-disclosure:${identity}:${sessionId}`;
  const [choices, setChoices] = useState(() => readChoices(storageKey));
  const unsaved = useRef<Choices | undefined>(undefined);

  function save(key: string, open: boolean) {
    const next = withChoice(unsaved.current ?? readChoices(storageKey), key, open);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...next].slice(-MAX_SAVED_CHOICES)));
      unsaved.current = undefined;
    } catch { unsaved.current = next; }
    // Merge saves from other windows on disk without moving unrelated folds in this view.
    setChoices(current => withChoice(current, key, open));
  }

  return <WorkDisclosureContext.Provider value={{ choices, save }}>{children}</WorkDisclosureContext.Provider>;
}

export function useWorkDisclosure(turnId: string, disclosure: string) {
  const context = useContext(WorkDisclosureContext);
  if (!context) throw Error('Work disclosure requires a transcript');
  const key = `${turnId}:${disclosure}`;
  return [context.choices.get(key), (open: boolean) => context.save(key, open)] as const;
}
