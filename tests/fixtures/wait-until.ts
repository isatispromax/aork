/** The suite's one synchronization primitive: poll `read` until `accept` holds and return the
 * value it accepted. Every real-Host wait funnels through here so one deadline policy exists,
 * just under the vitest deadline: contention from more workers can slow a wait but never fail
 * it, and a wait that outlives the deadline means the Host is wedged, which should fail loudly. */
export async function waitUntil<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value: T;
  do { value = await read(); if (accept(value)) return value; await new Promise(resolve => setTimeout(resolve, 20)); } while (Date.now() < deadline);
  throw Error(`Expected state not reached within ${timeoutMs}ms: ` + JSON.stringify(value!));
}
