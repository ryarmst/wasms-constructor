// Reads source maps, to say where in the original source something is. File names are text here and never paths on disk.

const DIGITS = new Map([..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].map((c, i) => [c, i]));

export interface SourceMap {
  sources: string[];
  /** For each generated line: column, source, line, column. */
  lines: Array<Array<[number, number, number, number]>>;
}

export function parseSourceMap(text: string): SourceMap | undefined {
  let json: { mappings?: unknown; sources?: unknown; sourceRoot?: unknown };
  try {
    json = JSON.parse(text.replace(/^\)\]\}'[^\n]*\n/, ""));
  } catch {
    return undefined;
  }
  if (typeof json?.mappings !== "string" || !Array.isArray(json.sources)) return undefined;
  const lines: SourceMap["lines"] = [];
  let source = 0;
  let line = 0;
  let column = 0;
  for (const generated of json.mappings.split(";")) {
    let at = 0;
    const segments: Array<[number, number, number, number]> = [];
    for (const segment of generated.split(",")) {
      const values: number[] = [];
      let value = 0;
      let shift = 0;
      for (const c of segment) {
        const digit = DIGITS.get(c);
        if (digit === undefined) return undefined;
        value += (digit & 31) * 2 ** shift;
        if (digit & 32) shift += 5;
        else {
          values.push(value & 1 ? -Math.floor(value / 2) : Math.floor(value / 2));
          value = shift = 0;
        }
      }
      at += values[0] ?? 0;
      if (values.length < 4) continue;
      segments.push([at, (source += values[1]!), (line += values[2]!), (column += values[3]!)]);
    }
    lines.push(segments);
  }
  return { sources: json.sources.map((s) => String(s ?? "").replace(/^webpack:\/\/[^/]*\//, "").slice(0, 300)), lines };
}

/** Counts lines and columns from 1. */
export function originalPosition(map: SourceMap, line: number, column: number): string | undefined {
  const segments = map.lines[line - 1];
  if (!segments?.length) return undefined;
  let low = 0;
  for (let high = segments.length; high - low > 1; ) {
    const middle = (low + high) >> 1;
    if (segments[middle]![0] <= column - 1) low = middle;
    else high = middle;
  }
  const [, source, original] = segments[low]!;
  const name = map.sources[source];
  return name ? `${name}:${original + 1}` : undefined;
}
