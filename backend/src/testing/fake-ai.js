'use strict';

/**
 * Fake Gemini client. Replies `Buddy (mock) reply: <latest user prompt>` after a delay; throws
 * when the latest prompt contains the word "fail" (to exercise the error path).
 *
 * @param {{ delayMs?: number }} [options]
 */
function createFakeAi({ delayMs = 300 } = {}) {
  /** @type {Array<{ systemInstruction: string, contents: Array<{ role: string, parts: Array<{ text: string }> }> }>} */
  const requests = [];
  return {
    requests,
    /**
     * @param {{ systemInstruction: string, contents: Array<{ role: string, parts: Array<{ text: string }> }>, signal?: AbortSignal }} request
     */
    async generate({ systemInstruction, contents, signal }) {
      requests.push({ systemInstruction, contents });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          },
          { once: true },
        );
      });
      // Each user message is its own part, prefixed with "Name: ". The latest prompt is the
      // last part of the last content without that prefix.
      const last = contents[contents.length - 1];
      const lastPart = last && last.parts.length > 0 ? last.parts[last.parts.length - 1].text : '';
      const sep = lastPart.indexOf(': ');
      const prompt = sep === -1 ? lastPart : lastPart.slice(sep + 2);
      if (/\bfail\b/i.test(prompt)) throw new Error('mock AI failure');
      return `Buddy (mock) reply: ${prompt}`;
    },
    reset() {
      requests.length = 0;
    },
  };
}

module.exports = { createFakeAi };
