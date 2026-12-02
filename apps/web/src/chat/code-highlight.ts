/**
 * Minimal syntax colouring for the code in chat answers: comments, strings, numbers and keywords
 * of the languages interview solutions are usually written in.
 *
 * It is a scanner, not a parser. It never changes the text: the tokens always join back to the
 * input, so copying a block yields exactly what the model wrote. A language it does not know, or
 * a block with no language, comes back as one plain token.
 */

export interface CodeToken {
  /** `null` is text shown in the default colour. */
  kind: 'comment' | 'string' | 'number' | 'keyword' | null;
  text: string;
}

interface Grammar {
  comment: string;
  string: string;
  keywords: ReadonlySet<string>;
  /** SQL keywords are matched whatever their case. */
  caseInsensitive?: boolean;
}

const words = (list: string) => new Set(list.split(' '));

const DOUBLE = String.raw`"(?:\\.|[^"\\\n])*"`;
/** Closed on its own line, so an apostrophe in prose does not swallow the lines after it. */
const SINGLE = String.raw`'(?:\\.|[^'\\\n])*'`;
/** One character or one escape, as in C, Java, Go and Rust; a Rust lifetime such as `'a` has no closing quote. */
const CHAR = String.raw`'(?:\\.[^'\n]{0,8}|[^'\\\n])'`;
const BACKTICK = '`(?:\\\\.|[^`\\\\])*`';
const SLASH_COMMENTS = String.raw`\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`;
const NUMBER = String.raw`\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)\b`;

const C_LIKE = { comment: SLASH_COMMENTS, string: `${DOUBLE}|${CHAR}` };

const GRAMMARS: Record<string, Grammar> = {
  python: {
    comment: String.raw`#[^\n]*`,
    string: String.raw`"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|${DOUBLE}|${SINGLE}`,
    keywords: words('False None True and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield'),
  },
  java: {
    ...C_LIKE,
    keywords: words('abstract boolean break byte case catch char class continue default do double else enum extends false final finally float for if implements import instanceof int interface long new null package private protected public record return short static super switch this throw throws true try var void while'),
  },
  cpp: {
    ...C_LIKE,
    keywords: words('auto bool break case catch char class const constexpr continue default delete do double else enum explicit false float for if include inline int long namespace new nullptr operator private protected public return short signed sizeof static struct switch template this throw true try typedef typename union unsigned using virtual void while'),
  },
  javascript: {
    comment: SLASH_COMMENTS,
    string: `${DOUBLE}|${SINGLE}|${BACKTICK}`,
    keywords: words('as async await break case catch class const continue default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null of private protected public readonly return static super switch this throw true try type typeof undefined var void while yield'),
  },
  go: {
    comment: SLASH_COMMENTS,
    string: `${DOUBLE}|${CHAR}|${BACKTICK}`,
    keywords: words('break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var'),
  },
  rust: {
    ...C_LIKE,
    keywords: words('as async await break const continue crate dyn else enum false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while'),
  },
  csharp: {
    ...C_LIKE,
    keywords: words('abstract as bool break case catch char class const continue default do double else enum false finally float for foreach if in int interface internal is long namespace new null out override private protected public readonly ref return static string struct switch this throw true try using var virtual void while'),
  },
  kotlin: {
    ...C_LIKE,
    keywords: words('as break by class companion continue data do else false for fun if import in interface is null object override package private protected public return super this throw true try val var when while'),
  },
  swift: {
    ...C_LIKE,
    keywords: words('as break case catch class continue default defer do else enum extension false for func guard if import in init let nil private protocol public return self static struct switch throw true try var where while'),
  },
  sql: {
    comment: String.raw`--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`,
    string: SINGLE,
    keywords: words('all and as asc between by case count cross delete desc distinct else end exists from full group having in inner insert into is join left like limit not null on or order outer over partition right select set then union update values when where with'),
    caseInsensitive: true,
  },
};

/** Fence labels that name a grammar above. */
const ALIASES: Record<string, string> = {
  py: 'python', python3: 'python',
  c: 'cpp', 'c++': 'cpp', cc: 'cpp', h: 'cpp', hpp: 'cpp',
  js: 'javascript', jsx: 'javascript', ts: 'javascript', tsx: 'javascript', typescript: 'javascript', node: 'javascript',
  golang: 'go', rs: 'rust', cs: 'csharp', 'c#': 'csharp', kt: 'kotlin', mysql: 'sql', postgresql: 'sql', postgres: 'sql',
};

const scanners = new Map<Grammar, RegExp>();
function scanner(grammar: Grammar): RegExp {
  let pattern = scanners.get(grammar);
  if (!pattern) {
    pattern = new RegExp(`(?<comment>${grammar.comment})|(?<string>${grammar.string})|(?<number>${NUMBER})|(?<word>[A-Za-z_$][\\w$]*)`, 'g');
    scanners.set(grammar, pattern);
  }
  return pattern;
}

/**
 * Split `code` into coloured runs for the fence label `language`.
 *
 * @returns Tokens whose `text` joins back to `code`; adjacent plain runs are merged.
 */
export function highlightCode(code: string, language: string | undefined): CodeToken[] {
  const name = language?.toLowerCase() ?? '';
  const grammar = GRAMMARS[ALIASES[name] ?? name];
  if (!grammar || !code) return [{ kind: null, text: code }];

  const tokens: CodeToken[] = [];
  const push = (kind: CodeToken['kind'], text: string) => {
    if (!text) return;
    const last = tokens.at(-1);
    if (kind === null && last?.kind === null) last.text += text;
    else tokens.push({ kind, text });
  };
  let at = 0;
  for (const match of code.matchAll(scanner(grammar))) {
    push(null, code.slice(at, match.index));
    const { comment, string, number, word } = match.groups!;
    if (comment !== undefined) push('comment', comment);
    else if (string !== undefined) push('string', string);
    else if (number !== undefined) push('number', number);
    else push(grammar.keywords.has(grammar.caseInsensitive ? word!.toLowerCase() : word!) ? 'keyword' : null, word!);
    at = match.index + match[0].length;
  }
  push(null, code.slice(at));
  return tokens;
}
