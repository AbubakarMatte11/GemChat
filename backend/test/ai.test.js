'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseTrigger, buildContext, SYSTEM_INSTRUCTION } = require('../src/services/aiService');

const msg = (id, authorId, text, authorName = authorId) => ({ id, authorId, authorName, text });

describe('parseTrigger', () => {
  it('replies to everything in the Buddy conversation', () => {
    assert.equal(parseTrigger('buddy-ai', 'hello there'), 'hello there');
    assert.equal(parseTrigger('buddy-ai', 'no mention @buddy'), 'no mention @buddy');
  });
  it('requires a leading @buddy (case-insensitive, word boundary) in human chats', () => {
    assert.equal(parseTrigger('bob', '@buddy what is 2+2?'), 'what is 2+2?');
    assert.equal(parseTrigger('bob', '@Buddy, hi'), 'hi');
    assert.equal(parseTrigger('bob', '@BUDDY: hi'), 'hi');
    assert.equal(parseTrigger('bob', '@buddy'), '');
    assert.equal(parseTrigger('bob', 'hey @buddy'), null);
    assert.equal(parseTrigger('bob', '@buddyx hi'), null);
    assert.equal(parseTrigger('bob', '@bud hi'), null);
    assert.equal(parseTrigger('bob', 'hello'), null);
  });
});

describe('buildContext', () => {
  it('maps roles, prefixes names, uses the prompt for the trigger', () => {
    const history = [
      msg('1', 'alice', 'hi bob', 'Alice'),
      msg('2', 'bob', 'hi alice', 'Bob'),
      msg('3', 'alice', '@buddy tell a joke', 'Alice'),
    ];
    const contents = buildContext(history, history[2], 'tell a joke');
    assert.deepEqual(contents, [
      {
        role: 'user',
        parts: [
          { text: 'Alice: hi bob' },
          { text: 'Bob: hi alice' },
          { text: 'Alice: tell a joke' },
        ],
      },
    ]);
  });

  it('alternates user/model and never starts with model', () => {
    const history = [
      msg('0', 'buddy-ai', 'earlier reply'),
      msg('1', 'alice', 'q1', 'Alice'),
      msg('2', 'buddy-ai', 'a1'),
      msg('3', 'alice', 'q2', 'Alice'),
    ];
    const contents = buildContext(history, history[3], 'q2');
    assert.deepEqual(contents, [
      { role: 'user', parts: [{ text: 'Alice: q1' }] },
      { role: 'model', parts: [{ text: 'a1' }] },
      { role: 'user', parts: [{ text: 'Alice: q2' }] },
    ]);
  });

  it('uses at most the last 20 messages up to the trigger', () => {
    const history = [];
    for (let i = 0; i < 30; i += 1)
      history.push(msg(String(i), i % 2 ? 'buddy-ai' : 'alice', `t${i}`, 'Alice'));
    const trigger = history[24];
    const contents = buildContext(history, trigger, 't24');
    const texts = contents.flatMap((c) => c.parts.map((p) => p.text));
    assert.equal(texts.length, 19); // window 5..24 = 20 messages, leading model turn (5) dropped
    assert.equal(texts[0], 'Alice: t6');
    assert.equal(texts[texts.length - 1], 'Alice: t24');
    assert.equal(contents[contents.length - 1].role, 'user');
  });

  it('appends the trigger if it is not in the fetched history', () => {
    const contents = buildContext(
      [msg('1', 'bob', 'x', 'Bob')],
      msg('9', 'alice', 'y', 'Alice'),
      'y',
    );
    assert.deepEqual(contents, [
      { role: 'user', parts: [{ text: 'Bob: x' }, { text: 'Alice: y' }] },
    ]);
  });

  it('system instruction names Buddy', () => {
    assert.match(SYSTEM_INSTRUCTION, /Buddy/);
  });
});
