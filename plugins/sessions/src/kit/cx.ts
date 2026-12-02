/** A class list from what may not be a class: CSS-module lookups are `string | undefined`, and a
 * conditional name arrives as `false`. */
export function cx(...classes: ReadonlyArray<string | boolean | null | undefined>): string {
  return classes.filter((value): value is string => typeof value === 'string' && value.length > 0).join(' ');
}
