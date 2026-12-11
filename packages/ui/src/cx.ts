/**
 * Class-name joiner. Filters out false/null/undefined so conditional classes
 * read as `cond && "..."` without leaking "false" into the DOM.
 *
 * Not `clsx`: this is four lines, and a dependency here ships into every
 * surface that consumes the package.
 */
export type ClassValue = string | false | null | undefined;

export function cx(...values: ClassValue[]): string {
  return values.filter((value): value is string => Boolean(value)).join(" ");
}
