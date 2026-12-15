/**
 * Mermaid as the model writes it, made drawable (Appendix H, 6.2).
 *
 * Shared by both sides of one contract: the prompts tell the model how to write
 * node labels (`MERMAID_LABEL_RULE`), and the renderer repairs the labels that
 * ignore the instruction (`repairMermaid`). Either alone leaves most diagrams
 * undrawn — the instruction is followed most of the time, not every time.
 */

/** Appended to every prompt that asks for a diagram. */
export const MERMAID_LABEL_RULE =
  'In mermaid flowcharts, wrap every node label in double quotes, e.g. A["Parse body (JSON)"] --> B{"Valid?"}. ' +
  'Use <br> for line breaks and never put a double quote inside a label.';

/** Node shapes, longest opener first so `((` is not read as `(`. */
const SHAPES: ReadonlyArray<readonly [open: string, close: string]> = [
  ['([', '])'],
  ['[[', ']]'],
  ['[(', ')]'],
  ['((', '))'],
  ['{{', '}}'],
  ['[', ']'],
  ['(', ')'],
  ['{', '}'],
];

const PAIRS: Record<string, string> = { '[': ']', '(': ')', '{': '}' };

/** Lines whose syntax is not node definitions; rewriting them would break them. */
const DIRECTIVE = /^(%%|classDef\b|class\b|style\b|linkStyle\b|click\b|subgraph\b|end\b|direction\b)/;

const isIdChar = (ch: string | undefined) => !!ch && /[A-Za-z0-9_]/.test(ch);

/**
 * Index where a label opened by `open` ends (the start of `close`), or -1.
 * Brackets of the opener's own kind nest, so `c(f(x))` closes at the last `)`;
 * other kinds are plain text, so `[f(x)]` closes at `]`.
 */
function labelEnd(line: string, from: number, open: string, close: string): number {
  const inner = open[open.length - 1];
  let depth = 0;
  for (let p = from; p < line.length; p++) {
    if (line[p] === '"') {
      const quote = line.indexOf('"', p + 1);
      if (quote === -1) return -1;
      p = quote;
      continue;
    }
    if (depth === 0 && line.startsWith(close, p)) return p;
    if (line[p] === inner) depth++;
    else if (line[p] === PAIRS[inner] && depth > 0) depth--;
  }
  return -1;
}

function repairLine(line: string): string {
  if (DIRECTIVE.test(line.trim())) return line;

  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];

    // Edge labels (`-->|text|`) and quoted strings have their own rules.
    if (ch === '|' || ch === '"') {
      const close = line.indexOf(ch, i + 1);
      const stop = close === -1 ? line.length : close + 1;
      out += line.slice(i, stop);
      i = stop;
      continue;
    }

    if (!isIdChar(ch) || isIdChar(line[i - 1])) {
      out += ch;
      i++;
      continue;
    }

    let j = i;
    while (isIdChar(line[j])) j++;
    out += line.slice(i, j);
    i = j;

    const shape = SHAPES.find(([open]) => line.startsWith(open, j));
    if (!shape) continue;
    const [open, close] = shape;
    const start = j + open.length;
    const end = labelEnd(line, start, open, close);
    if (end === -1) continue; // Unterminated — still streaming, or not a label.

    const label = line.slice(start, end);
    const trimmed = label.trim();
    const quoted = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"');
    out += quoted ? open + label + close : `${open}"${label.replace(/"/g, '#quot;')}"${close}`;
    i = end + close.length;
  }
  return out;
}

/**
 * Quote every unquoted node label in a flowchart, so punctuation the model put
 * in a label — `(`, `:`, `'`, `{` — is read as text, not syntax. Other diagram
 * types are returned unchanged: their grammars differ and are rarely broken
 * this way. A valid diagram stays valid, so callers may try the original first.
 */
export function repairMermaid(source: string): string {
  const lines = source.split('\n');
  const header = lines.findIndex((line) => line.trim() !== '' && !line.trim().startsWith('%%'));
  if (header === -1 || !/^(graph|flowchart)\b/.test(lines[header].trim())) return source;

  return lines.map((line, index) => (index <= header ? line : repairLine(line))).join('\n');
}

/** Mermaid diagram types, as their first word is spelled. */
const DIAGRAM_TYPES = [
  'flowchart', 'graph', 'sequenceDiagram', 'classDiagram', 'stateDiagram', 'erDiagram',
  'gantt', 'pie', 'journey', 'mindmap', 'timeline',
] as const;

/**
 * The Mermaid source in a fenced block, or null when the block is not a diagram.
 *
 * The prompts ask for a ```mermaid fence, but the model sometimes names the
 * diagram type instead — ```flowchart, with the `flowchart TD` header left out
 * of the body — and that block rendered as plain code. A fence named after a
 * diagram type is read as Mermaid, its header restored when missing.
 */
export function mermaidFromFence(language: string | undefined, code: string): string | null {
  if (!language) return null;
  if (language.toLowerCase() === 'mermaid') return code;
  const type = DIAGRAM_TYPES.find((t) => t.toLowerCase() === language.toLowerCase());
  if (!type) return null;
  if (new RegExp(`^\\s*${type}\\b`, 'i').test(code)) return code;
  const header = type === 'flowchart' || type === 'graph' ? `${type} TD` : type;
  return `${header}\n${code}`;
}
