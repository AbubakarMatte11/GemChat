/**
 * A small, safe Markdown renderer for Buddy (AI) messages.
 *
 * Design: `parseMarkdown()` turns text into an abstract node tree that can only contain
 * whitelisted tags; all user content lives in text nodes. `toDom()` builds real DOM nodes with
 * createElement/createTextNode (no innerHTML) and `toHtml()` produces an escaped string (used
 * by the unit tests). Links are only emitted for absolute http(s) URLs.
 *
 * Supported: fenced code blocks, inline code, **bold** and __bold__, *italic* and _italic_,
 * ~~strike~~, [links](https://…), bare http(s) URLs, bullet/numbered (nested) lists,
 * headings (rendered as bold paragraphs), blockquotes, horizontal rules, paragraphs and
 * line breaks.
 *
 * Pure module: no DOM globals are touched at import time.
 */

/** @typedef {{ type: 'text', value: string }} TextNode */
/** @typedef {{ type: 'element', tag: string, attrs: Record<string, string> | null, children: MdNode[] }} ElementNode */
/** @typedef {TextNode | ElementNode} MdNode */

const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'strong',
  'em',
  'del',
  'code',
  'pre',
  'ul',
  'ol',
  'li',
  'a',
  'blockquote',
  'hr',
]);
const ALLOWED_ATTRS = {
  a: new Set(['href', 'rel', 'target']),
  ol: new Set(['start']),
  p: new Set(['class']),
  pre: new Set(['data-lang']),
};
const MAX_DEPTH = 8;
const LINK_REL = 'noopener noreferrer nofollow';

/** @returns {TextNode} */
const text = (value) => ({ type: 'text', value });
/** @returns {ElementNode} */
const el = (tag, attrs = null, children = []) => ({ type: 'element', tag, attrs, children });

/**
 * Validate a URL: only absolute http(s) URLs are allowed. Returns the normalised href or null.
 * @param {string} raw
 */
export function safeUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

function linkNode(href, children) {
  return el('a', { href, rel: LINK_REL, target: '_blank' }, children);
}

/**
 * Split a bare URL match into the URL and trailing punctuation that is probably prose
 * ("see https://example.com." → URL without the full stop). Balanced ")" are kept.
 */
export function trimUrl(raw) {
  // Linear: count parentheses once, then peel trailing characters off the end.
  let open = 0;
  let close = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '(') open++;
    else if (raw[i] === ')') close++;
  }
  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1];
    if (TRAILING_PUNCTUATION.has(last)) end--;
    else if (last === ')' && close > open) {
      close--;
      end--;
    } else break;
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?', "'", '"', '*', '_', '~', '>']);

// ---------------------------------------------------------------------------------------
// Inline parsing
// ---------------------------------------------------------------------------------------

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

/**
 * Inline rules, tried at each position; the earliest match wins (ties: list order).
 * Regexes are global so `lastIndex` can be positioned; they are re-positioned before every
 * use, so recursive calls don't interfere.
 */
const INLINE_RULES = [
  {
    re: /`([^`\n]+)`/g,
    build: (m) => [el('code', null, [text(m[1])])],
  },
  {
    re: /\[([^[\]\n]+)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)\s*\)/g,
    build: (m, ctx) => {
      const href = ctx.inLink ? null : safeUrl(m[2]);
      if (!href) return [text(m[0])];
      return [linkNode(href, parseInline(m[1], { ...ctx, inLink: true, depth: ctx.depth + 1 }))];
    },
  },
  {
    re: URL_RE,
    build: (m, ctx) => {
      const url = trimUrl(m[0]);
      const href = ctx.inLink ? null : safeUrl(url);
      return { nodes: [href ? linkNode(href, [text(url)]) : text(url)], length: url.length };
    },
  },
  {
    re: /\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g,
    build: (m, ctx) => [el('strong', null, [el('em', null, parseInline(m[1], next(next(ctx))))])],
  },
  {
    re: /\*\*(?=\S)([\s\S]*?\S)\*\*|(?<![\p{L}\p{N}_])__(?=\S)([\s\S]*?\S)__(?![\p{L}\p{N}_])/gu,
    build: (m, ctx) => [el('strong', null, parseInline(m[1] ?? m[2], next(ctx)))],
  },
  {
    re: /~~(?=\S)([\s\S]*?\S)~~/g,
    build: (m, ctx) => [el('del', null, parseInline(m[1], next(ctx)))],
  },
  {
    re: /\*(?=[^\s*])([^*]*?[^\s*])\*|(?<![\p{L}\p{N}_])_(?=[^\s_])([^_]*?[^\s_])_(?![\p{L}\p{N}_])/gu,
    build: (m, ctx) => [el('em', null, parseInline(m[1] ?? m[2], next(ctx)))],
  },
];

const next = (ctx) => ({ ...ctx, depth: ctx.depth + 1 });

/**
 * Parse inline Markdown into nodes.
 * @param {string} src
 * @param {{ depth?: number, inLink?: boolean }} [ctx]
 * @returns {MdNode[]}
 */
export function parseInline(src, ctx = {}) {
  const context = { depth: ctx.depth ?? 0, inLink: Boolean(ctx.inLink) };
  const input = String(src ?? '');
  if (context.depth > MAX_DEPTH) return input ? [text(input)] : [];
  /** @type {MdNode[]} */
  const out = [];
  let pos = 0;
  // Per-rule cache of the next match. A regex search from an earlier position that found a
  // match at index >= pos (or found nothing) gives the same answer from pos, so each rule is
  // only re-run when its cached match was consumed by another rule. This keeps the scan close
  // to linear instead of re-searching the rest of the input for every token.
  /** @type {(RegExpExecArray | null | undefined)[]} */
  const next = new Array(INLINE_RULES.length);
  while (pos < input.length) {
    let best = null;
    for (let i = 0; i < INLINE_RULES.length; i++) {
      const rule = INLINE_RULES[i];
      let m = next[i];
      if (m === undefined || (m !== null && m.index < pos)) {
        rule.re.lastIndex = pos;
        m = rule.re.exec(input);
        next[i] = m;
      }
      if (m && (!best || m.index < best.m.index)) best = { rule, m };
    }
    if (!best) break;
    const { rule, m } = best;
    if (m.index > pos) out.push(text(input.slice(pos, m.index)));
    const built = rule.build(m, context);
    const nodes = Array.isArray(built) ? built : built.nodes;
    const length = Array.isArray(built) ? m[0].length : built.length;
    out.push(...nodes);
    pos = m.index + Math.max(1, length);
  }
  if (pos < input.length) out.push(text(input.slice(pos)));
  return mergeText(out);
}

function mergeText(nodes) {
  const out = [];
  for (const node of nodes) {
    const prev = out.at(-1);
    if (node.type === 'text' && prev?.type === 'text') prev.value += node.value;
    else if (node.type !== 'text' || node.value) out.push(node);
  }
  return out;
}

/** Inline-parse several lines, joined by <br>. */
function inlineLines(lines, depth) {
  const out = [];
  lines.forEach((line, i) => {
    if (i > 0) out.push(el('br'));
    out.push(...parseInline(line.trim(), { depth }));
  });
  return out;
}

// ---------------------------------------------------------------------------------------
// Block parsing
// ---------------------------------------------------------------------------------------

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const BLANK_RE = /^\s*$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^ {0,3}>/;

const indentWidth = (ws) => ws.replace(/\t/g, '    ').length;

/**
 * Parse Markdown source into a node tree.
 * @param {string} src
 * @returns {MdNode[]}
 */
export function parseMarkdown(src) {
  const input = String(src ?? '').replace(/\r\n?/g, '\n');
  if (input.length <= MAX_MARKDOWN_CHARS) return parseBlocks(input.split('\n'), 0);
  // Very long input: format the first part, show the rest as plain text (bounded work).
  const cut = input.lastIndexOf('\n', MAX_MARKDOWN_CHARS);
  const split = cut > MAX_MARKDOWN_CHARS / 2 ? cut : MAX_MARKDOWN_CHARS;
  return [
    ...parseBlocks(input.slice(0, split).split('\n'), 0),
    el('p', { class: 'md-plain' }, [text(input.slice(split).replace(/^\n/, ''))]),
  ];
}

/** Input beyond this many characters is rendered as plain text. */
export const MAX_MARKDOWN_CHARS = 8000;

const parseCache = new Map();
const PARSE_CACHE_SIZE = 300;

/**
 * Memoised parseMarkdown (trees are never mutated by the renderers). Used by the chat view
 * and the sidebar preview so re-renders and chat switches don't re-parse the same text.
 * @param {string} src
 */
export function parseMarkdownCached(src) {
  const key = String(src ?? '');
  let nodes = parseCache.get(key);
  if (nodes) {
    parseCache.delete(key); // refresh LRU position
  } else {
    nodes = parseMarkdown(key);
    if (parseCache.size >= PARSE_CACHE_SIZE) parseCache.delete(parseCache.keys().next().value);
  }
  parseCache.set(key, nodes);
  return nodes;
}

function parseBlocks(lines, depth) {
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length) out.push(el('p', null, inlineLines(para, depth)));
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    const fence = FENCE_RE.exec(line);
    if (fence) {
      flush();
      const marker = fence[1];
      const lang = fence[2];
      const body = [];
      i++;
      while (i < lines.length && !isClosingFence(lines[i], marker)) body.push(lines[i++]);
      i++; // closing fence (or end of input)
      out.push(
        el('pre', lang ? { 'data-lang': lang } : null, [el('code', null, [text(body.join('\n'))])]),
      );
      continue;
    }
    if (BLANK_RE.test(line)) {
      flush();
      i++;
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      out.push(
        el('p', { class: 'md-heading' }, [el('strong', null, parseInline(heading[2], { depth }))]),
      );
      i++;
      continue;
    }
    if (HR_RE.test(line)) {
      flush();
      out.push(el('hr'));
      i++;
      continue;
    }
    if (QUOTE_RE.test(line) && depth < MAX_DEPTH) {
      flush();
      const quoted = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        quoted.push(lines[i].replace(/^ {0,3}> ?/, ''));
        i++;
      }
      out.push(el('blockquote', null, parseBlocks(quoted, depth + 1)));
      continue;
    }
    if (LIST_RE.test(line) && depth < MAX_DEPTH) {
      flush();
      const [list, nextIndex] = parseList(lines, i, depth);
      out.push(list);
      i = nextIndex;
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out;
}

function isClosingFence(line, marker) {
  const trimmed = line.trim();
  return trimmed.length >= marker.length && trimmed === marker[0].repeat(trimmed.length);
}

/** @returns {[ElementNode, number]} */
function parseList(lines, start, depth) {
  const first = /** @type {RegExpExecArray} */ (LIST_RE.exec(lines[start]));
  const baseIndent = indentWidth(first[1]);
  const ordered = /\d/.test(first[2]);
  const startNumber = ordered ? parseInt(first[2], 10) : 1;
  /** @type {{ lines: string[], sublists: ElementNode[] }[]} */
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const m = LIST_RE.exec(line);
    if (m) {
      const indent = indentWidth(m[1]);
      if (indent < baseIndent) break;
      const current = items.at(-1);
      if (indent >= baseIndent + 2 && current) {
        if (depth + 1 < MAX_DEPTH) {
          const [sub, nextIndex] = parseList(lines, i, depth + 1);
          current.sublists.push(sub);
          i = nextIndex;
        } else {
          current.lines.push(line.trim());
          i++;
        }
        continue;
      }
      if (/\d/.test(m[2]) !== ordered) break;
      items.push({ lines: [m[3]], sublists: [] });
      i++;
      continue;
    }
    if (BLANK_RE.test(line)) {
      let j = i + 1;
      while (j < lines.length && BLANK_RE.test(lines[j])) j++;
      const following = j < lines.length ? LIST_RE.exec(lines[j]) : null;
      if (following && indentWidth(following[1]) >= baseIndent) {
        i = j;
        continue;
      }
      break;
    }
    const current = items.at(-1);
    if (current && /^\s+\S/.test(line) && current.sublists.length === 0) {
      current.lines.push(line.trim()); // indented continuation line
      i++;
      continue;
    }
    break;
  }
  const attrs = ordered && startNumber !== 1 ? { start: String(startNumber) } : null;
  const children = items.map((item) =>
    el('li', null, [...inlineLines(item.lines, depth), ...item.sublists]),
  );
  return [el(ordered ? 'ol' : 'ul', attrs, children), i];
}

// ---------------------------------------------------------------------------------------
// Plain text helpers
// ---------------------------------------------------------------------------------------

/**
 * Turn plain text (human messages) into text + safe link nodes. Line breaks are kept in the
 * text nodes (render with `white-space: pre-wrap`).
 * @param {string} src
 * @returns {MdNode[]}
 */
export function linkify(src) {
  const input = String(src ?? '');
  const out = [];
  let pos = 0;
  URL_RE.lastIndex = 0;
  let m;
  while ((m = URL_RE.exec(input))) {
    const url = trimUrl(m[0]);
    const href = safeUrl(url);
    if (m.index > pos) out.push(text(input.slice(pos, m.index)));
    out.push(href ? linkNode(href, [text(url)]) : text(url));
    pos = m.index + url.length;
    URL_RE.lastIndex = pos;
  }
  if (pos < input.length) out.push(text(input.slice(pos)));
  return mergeText(out);
}

const plainCache = new Map();

/**
 * Flatten Markdown to plain text (for list previews and screen-reader announcements).
 * Memoised: the sidebar asks for the same last message on every render.
 */
export function toPlainText(src) {
  const key = String(src ?? '');
  const cached = plainCache.get(key);
  if (cached !== undefined) return cached;
  const parts = [];
  const walk = (nodes) => {
    for (const node of nodes) {
      if (node.type === 'text') parts.push(node.value);
      else if (node.tag === 'br' || node.tag === 'hr') parts.push(' ');
      else {
        walk(node.children);
        if (['p', 'li', 'pre', 'blockquote'].includes(node.tag)) parts.push(' ');
      }
    }
  };
  walk(parseMarkdownCached(key));
  const result = parts.join('').replace(/\s+/g, ' ').trim();
  if (plainCache.size >= PARSE_CACHE_SIZE) plainCache.delete(plainCache.keys().next().value);
  plainCache.set(key, result);
  return result;
}

// ---------------------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------------------

function allowedAttrs(tag, attrs) {
  const allowed = ALLOWED_ATTRS[tag];
  if (!attrs || !allowed) return [];
  return Object.entries(attrs).filter(([name, value]) => {
    if (!allowed.has(name)) return false;
    if (name === 'href') return safeUrl(value) !== null;
    return true;
  });
}

/**
 * Render nodes to a DocumentFragment using DOM APIs only.
 * @param {MdNode[]} nodes
 * @param {Document} [doc]
 * @returns {DocumentFragment}
 */
export function toDom(nodes, doc = globalThis.document) {
  const frag = doc.createDocumentFragment();
  const build = (node) => {
    if (node.type === 'text') return doc.createTextNode(node.value);
    if (!ALLOWED_TAGS.has(node.tag)) return doc.createTextNode('');
    const element = doc.createElement(node.tag);
    for (const [name, value] of allowedAttrs(node.tag, node.attrs)) {
      element.setAttribute(name, value);
    }
    for (const child of node.children) element.appendChild(build(child));
    return element;
  };
  for (const node of nodes) frag.appendChild(build(node));
  return frag;
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);

/**
 * Render nodes to an escaped HTML string (for tests / debugging; the app uses toDom()).
 * @param {MdNode[]} nodes
 */
export function toHtml(nodes) {
  return nodes
    .map((node) => {
      if (node.type === 'text') return escapeHtml(node.value);
      if (!ALLOWED_TAGS.has(node.tag)) return '';
      const attrs = allowedAttrs(node.tag, node.attrs)
        .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`)
        .join('');
      if (node.tag === 'br' || node.tag === 'hr') return `<${node.tag}${attrs}>`;
      return `<${node.tag}${attrs}>${toHtml(node.children)}</${node.tag}>`;
    })
    .join('');
}

/** Convenience: Markdown source → escaped HTML string. */
export const markdownToHtml = (src) => toHtml(parseMarkdown(src));
