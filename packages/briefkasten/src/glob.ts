/**
 * Compiles a filter glob to an anchored RegExp.
 *
 * Grammar (the same as the CLI `--filter` and config `allow` lists):
 *   - `*`  matches any run of non-":" characters (within one segment)
 *   - `**` matches anything, including ":"
 *   - everything else is literal
 *
 * Segments are separated by ":". A single `*` never crosses a ":", not even at the end: `github:*`
 * matches `github:push` but not `github:acme/shop:push`; write `github:**` for every target.
 */
export function compileFilter(glob: string): RegExp {
  let pattern = "";
  for (let index = 0; index < glob.length; index++) {
    const char = glob.charAt(index);
    if (char === "*") {
      if (glob.charAt(index + 1) === "*") {
        pattern += ".*";
        index += 1;
        continue;
      }
      pattern += "[^:]*";
      continue;
    }
    pattern += char.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}

export function matchesAny(filters: readonly RegExp[], value: string): boolean {
  return filters.some((filter) => filter.test(value));
}

export function compileFilters(globs: readonly string[]): RegExp[] {
  return globs.map(compileFilter);
}
