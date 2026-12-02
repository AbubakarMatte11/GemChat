import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_MARKDOWN_CHARS,
  linkify,
  markdownToHtml as md,
  parseMarkdown,
  parseMarkdownCached,
  safeUrl,
  toHtml,
  toPlainText,
  trimUrl,
} from '../js/ui/markdown.js';

/** Collect every element node in a tree. */
function elements(nodes, out = []) {
  for (const n of nodes) {
    if (n.type === 'element') {
      out.push(n);
      elements(n.children, out);
    }
  }
  return out;
}

const ALLOWED = new Set([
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

describe('markdown formatting', () => {
  test('paragraphs and line breaks', () => {
    assert.equal(md('one\ntwo\n\nthree'), '<p>one<br>two</p><p>three</p>');
  });

  test('bold, italic, strike and combined emphasis', () => {
    assert.equal(
      md('**b** __b2__ *i* _i2_ ~~s~~'),
      '<p><strong>b</strong> <strong>b2</strong> <em>i</em> <em>i2</em> <del>s</del></p>',
    );
    assert.equal(md('***both***'), '<p><strong><em>both</em></strong></p>');
    assert.equal(
      md('**bold with *italic* inside**'),
      '<p><strong>bold with <em>italic</em> inside</strong></p>',
    );
  });

  test('underscores inside words are not emphasis', () => {
    assert.equal(md('use snake_case_name here'), '<p>use snake_case_name here</p>');
  });

  test('unclosed markers stay literal', () => {
    assert.equal(md('**unclosed and *also'), '<p>**unclosed and *also</p>');
    assert.equal(md('2 * 3 * 4'), '<p>2 * 3 * 4</p>');
  });

  test('inline code is literal', () => {
    assert.equal(md('run `npm **i**` now'), '<p>run <code>npm **i**</code> now</p>');
  });

  test('fenced code blocks keep content verbatim and the language', () => {
    assert.equal(
      md('before\n```js\nconst a = 1;\n\n**not bold**\n```\nafter'),
      '<p>before</p><pre data-lang="js"><code>const a = 1;\n\n**not bold**</code></pre><p>after</p>',
    );
  });

  test('unterminated code fence runs to the end', () => {
    assert.equal(md('```\nopen'), '<pre><code>open</code></pre>');
  });

  test('bullet lists, numbered lists and nesting', () => {
    assert.equal(
      md('- a\n- b\n  - c\n- d'),
      '<ul><li>a</li><li>b<ul><li>c</li></ul></li><li>d</li></ul>',
    );
    assert.equal(md('* x\n+ y'), '<ul><li>x</li><li>y</li></ul>');
    assert.equal(md('1. one\n2. two'), '<ol><li>one</li><li>two</li></ol>');
    assert.equal(md('3) three\n4) four'), '<ol start="3"><li>three</li><li>four</li></ol>');
  });

  test('loose lists (blank lines between items) stay one list', () => {
    assert.equal(md('1. a\n\n2. b'), '<ol><li>a</li><li>b</li></ol>');
  });

  test('list followed by paragraph', () => {
    assert.equal(md('- a\n\nText'), '<ul><li>a</li></ul><p>Text</p>');
  });

  test('headings, quotes and rules', () => {
    assert.equal(md('## Title'), '<p class="md-heading"><strong>Title</strong></p>');
    assert.equal(md('> quoted\n> more'), '<blockquote><p>quoted<br>more</p></blockquote>');
    assert.equal(md('a\n\n---\n\nb'), '<p>a</p><hr><p>b</p>');
  });

  test('links: markdown and bare URLs', () => {
    assert.equal(
      md('[Docs](https://example.com/docs)'),
      '<p><a href="https://example.com/docs" rel="noopener noreferrer nofollow" target="_blank">Docs</a></p>',
    );
    assert.equal(
      md('see https://example.com/a_b.'),
      '<p>see <a href="https://example.com/a_b" rel="noopener noreferrer nofollow" target="_blank">https://example.com/a_b</a>.</p>',
    );
    assert.equal(
      md('[wiki](https://en.wikipedia.org/wiki/Foo_(bar))'),
      '<p><a href="https://en.wikipedia.org/wiki/Foo_(bar)" rel="noopener noreferrer nofollow" target="_blank">wiki</a></p>',
    );
  });

  test('no links nested inside links', () => {
    const html = md('[https://a.com](https://b.com)');
    assert.equal((html.match(/<a /g) || []).length, 1);
    assert.match(html, /href="https:\/\/b\.com\/"/);
  });

  test('CRLF input', () => {
    assert.equal(md('a\r\nb'), '<p>a<br>b</p>');
  });

  test('empty and nullish input', () => {
    assert.deepEqual(parseMarkdown(''), []);
    assert.deepEqual(parseMarkdown(null), []);
  });
});

describe('markdown XSS safety', () => {
  const payloads = [
    '<img src=x onerror=alert(1)>',
    '"><script>alert(1)</script>',
    '<svg/onload=alert(1)>',
    '**<b onclick="x()">x</b>**',
    '<a href="javascript:alert(1)">x</a>',
    '`<script>`',
    '```\n</code></pre><script>alert(1)</script>\n```',
    '- <iframe src="https://evil.example"></iframe>',
    '[x](https://a.com" onmouseover="alert(1))',
    "[x](https://a.com' onmouseover='alert(1))",
    '<style>body{display:none}</style>',
    '&lt;script&gt;',
  ];

  for (const payload of payloads) {
    test(`escapes ${JSON.stringify(payload)}`, () => {
      const nodes = parseMarkdown(payload);
      for (const node of elements(nodes)) {
        assert.ok(ALLOWED.has(node.tag), `unexpected tag ${node.tag}`);
        for (const name of Object.keys(node.attrs || {})) {
          assert.ok(!/^on/i.test(name), `event handler attribute ${name}`);
        }
      }
      const html = toHtml(nodes);
      assert.doesNotMatch(html, /<(script|img|svg|iframe|style|b)[\s>/]/i);
      // Text is escaped, so every remaining "<" starts a real tag: inspect their attributes.
      for (const [, tag, attrs] of html.matchAll(/<\/?([a-z]+)([^>]*)>/g)) {
        assert.ok(ALLOWED.has(tag), `unexpected tag ${tag}`);
        assert.doesNotMatch(attrs, /\son\w+=/i);
        assert.doesNotMatch(attrs, /href="(?!https?:)/i);
      }
      assert.doesNotMatch(html, /href="(?!https?:)/i);
    });
  }

  test('text survives escaping verbatim', () => {
    assert.equal(md('<img src=x onerror=alert(1)>'), '<p>&lt;img src=x onerror=alert(1)&gt;</p>');
    assert.equal(md('&amp;'), '<p>&amp;amp;</p>');
  });

  const badLinks = [
    '[x](javascript:alert(1))',
    '[x](JaVaScRiPt:alert(1))',
    '[x](  javascript:alert(1))',
    '[x](java\tscript:alert(1))',
    '[x](data:text/html;base64,PHNjcmlwdD4=)',
    '[x](vbscript:msgbox(1))',
    '[x](//evil.example)',
    '[x](/relative)',
    '[x](mailto:a@b.c)',
  ];
  for (const src of badLinks) {
    test(`rejects unsafe link ${JSON.stringify(src)}`, () => {
      const links = elements(parseMarkdown(src)).filter((n) => n.tag === 'a');
      assert.equal(links.length, 0);
    });
  }

  test('attribute breakout in an http URL is neutralised', () => {
    const [link] = elements(parseMarkdown('[x](https://a.com" onmouseover="alert(1))')).filter(
      (n) => n.tag === 'a',
    );
    if (link) {
      assert.doesNotMatch(link.attrs.href, /"/);
      assert.deepEqual(Object.keys(link.attrs).sort(), ['href', 'rel', 'target']);
    }
  });

  test('links always carry rel and target', () => {
    const [link] = elements(parseMarkdown('https://example.com')).filter((n) => n.tag === 'a');
    assert.equal(link.attrs.rel, 'noopener noreferrer nofollow');
    assert.equal(link.attrs.target, '_blank');
  });

  test('toHtml drops non-whitelisted nodes injected into the tree', () => {
    const html = toHtml([
      { type: 'element', tag: 'script', attrs: null, children: [{ type: 'text', value: 'x' }] },
      {
        type: 'element',
        tag: 'a',
        attrs: { href: 'javascript:alert(1)', onclick: 'x' },
        children: [],
      },
    ]);
    assert.equal(html, '<a></a>');
  });

  test('deeply nested input does not blow the stack', () => {
    const deep = '>'.repeat(5000) + ' x';
    assert.doesNotThrow(() => parseMarkdown(deep));
    const stars = '**'.repeat(3000) + 'x' + '**'.repeat(3000);
    assert.doesNotThrow(() => parseMarkdown(stars));
    const list = Array.from({ length: 200 }, (_, i) => `${' '.repeat(i * 2)}- item`).join('\n');
    assert.doesNotThrow(() => parseMarkdown(list));
  });
});

describe('helpers', () => {
  test('safeUrl', () => {
    assert.equal(safeUrl('https://example.com'), 'https://example.com/');
    assert.equal(safeUrl('HTTP://EXAMPLE.com/a'), 'http://example.com/a');
    assert.equal(safeUrl('javascript:alert(1)'), null);
    assert.equal(safeUrl('https://'), null);
    assert.equal(safeUrl(''), null);
  });

  test('trimUrl strips trailing punctuation but keeps balanced parens', () => {
    assert.equal(trimUrl('https://a.com/x.'), 'https://a.com/x');
    assert.equal(trimUrl('https://a.com/x),'), 'https://a.com/x');
    assert.equal(trimUrl('https://a.com/(x)'), 'https://a.com/(x)');
  });

  test('linkify keeps text (including newlines and markup) as text', () => {
    assert.equal(
      toHtml(linkify('hi <b>\nhttps://a.com/x, ok')),
      'hi &lt;b&gt;\n<a href="https://a.com/x" rel="noopener noreferrer nofollow" target="_blank">https://a.com/x</a>, ok',
    );
    assert.equal(toHtml(linkify('javascript:alert(1)')), 'javascript:alert(1)');
    assert.equal(toHtml(linkify('**not markdown**')), '**not markdown**');
  });

  test('toPlainText flattens markdown for previews', () => {
    assert.equal(toPlainText('**Hi** there\n- a\n- b\n```\ncode\n```'), 'Hi there a b code');
    assert.equal(toPlainText('<b>x</b>'), '<b>x</b>');
  });
});

describe('performance on pathological input', () => {
  /** Best of three runs, so JIT warm-up and GC pauses don't make the test flaky. */
  function bestMs(fn) {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      fn();
      best = Math.min(best, performance.now() - t);
    }
    return best;
  }
  const cases = {
    'URL followed by many ")"': 'http://a' + ')'.repeat(3990),
    'long URL followed by many ")"': 'https://example.com/' + ')'.repeat(40_000),
    '"> **a*" repeated': '> **a*'.repeat(700),
    '"> **a*" repeated past the cap': '> **a*'.repeat(7000),
    'unclosed strong': '**a '.repeat(2000),
    'unclosed links': '[a]('.repeat(2000),
    backticks: '`a'.repeat(4000),
    'mixed markers': '**a _b *c ~~d [e](f `g '.repeat(400),
  };
  for (const [name, input] of Object.entries(cases)) {
    test(`linkify + parseMarkdown stay fast: ${name}`, () => {
      const ms = bestMs(() => {
        linkify(input);
        parseMarkdown(input);
      });
      assert.ok(ms < 50, `${name} took ${ms.toFixed(1)} ms`);
    });
  }

  test('input beyond the cap is kept as plain text', () => {
    const tail = '**not bold** <b>x</b>';
    const nodes = parseMarkdown('a\n'.repeat(MAX_MARKDOWN_CHARS) + tail);
    const last = nodes.at(-1);
    assert.equal(last.tag, 'p');
    assert.equal(last.attrs.class, 'md-plain');
    assert.ok(last.children[0].value.endsWith(tail));
  });

  test('parseMarkdownCached returns the same tree for the same text', () => {
    assert.equal(parseMarkdownCached('**x**'), parseMarkdownCached('**x**'));
    assert.equal(toHtml(parseMarkdownCached('**x**')), '<p><strong>x</strong></p>');
  });

  test('trimUrl is unchanged for balanced and trailing punctuation cases', () => {
    assert.equal(trimUrl('http://a' + ')'.repeat(5)), 'http://a');
    assert.equal(trimUrl('https://a.com/(x))'), 'https://a.com/(x)');
    assert.equal(trimUrl('https://a.com/x?).'), 'https://a.com/x');
  });
});
