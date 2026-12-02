'use strict';

/**
 * Production AI dependency backed by the Gemini API (@google/genai).
 *
 * Only a complete answer is returned: a blocked prompt, a response without text, or one that
 * stopped for any reason other than STOP (MAX_TOKENS, SAFETY, RECITATION, ...) throws, so the
 * caller sends an error notice instead of storing an empty or truncated message.
 * @param {{ apiKey: string, model: string, maxOutputTokens?: number }} options
 */
function createGeminiAi({ apiKey, model, maxOutputTokens = 4096 }) {
  const { GoogleGenAI } = require('@google/genai');
  const client = new GoogleGenAI({ apiKey });

  return {
    model,
    /**
     * @param {{ systemInstruction: string, contents: Array<{ role: string, parts: Array<{ text: string }> }>, signal?: AbortSignal }} request
     * @returns {Promise<string>}
     */
    async generate({ systemInstruction, contents, signal }) {
      const response = await client.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction,
          maxOutputTokens,
          ...(signal ? { abortSignal: signal } : {}),
        },
      });
      const blockReason = response.promptFeedback?.blockReason;
      if (blockReason) throw new Error(`Gemini blocked the prompt (blockReason: ${blockReason})`);
      const reason = response.candidates?.[0]?.finishReason;
      if (reason !== undefined && reason !== 'STOP') {
        throw new Error(`Gemini did not complete the reply (finishReason: ${reason})`);
      }
      const text = response.text;
      if (typeof text !== 'string' || text.trim() === '') {
        throw new Error(`Gemini returned no text (finishReason: ${reason ?? 'none'})`);
      }
      return text;
    },
  };
}

module.exports = { createGeminiAi };
