import test from "node:test";
import assert from "node:assert/strict";
import { createGeminiGateway } from "../../src/modules/ai/gemini-gateway";
import { AppError } from "../../src/utils/AppError";

test("Gemini gateway parses a successful provider response", async () => {
  const gateway = createGeminiGateway({
    apiKey: "test-key",
    model: "gemini-test",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Verified batch information is available." }] } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  assert.equal(
    await gateway.generate({
      systemInstruction: "Be a KrishiHaat assistant.",
      history: [],
      message: "What is available?",
    }),
    "Verified batch information is available.",
  );
});

test("Gemini gateway rejects missing configuration and malformed/quota provider responses", async () => {
  await assert.rejects(
    createGeminiGateway({ apiKey: "" }).generate({
      systemInstruction: "test",
      history: [],
      message: "test",
    }),
    (error: unknown) => error instanceof AppError && error.code === "AI_UNAVAILABLE",
  );

  await assert.rejects(
    createGeminiGateway({
      apiKey: "test-key",
      fetchImpl: async () => new Response("{}", { status: 200 }),
    }).generate({ systemInstruction: "test", history: [], message: "test" }),
    (error: unknown) => error instanceof AppError && error.code === "AI_UNAVAILABLE",
  );

  await assert.rejects(
    createGeminiGateway({
      apiKey: "test-key",
      fetchImpl: async () => new Response("{}", { status: 429 }),
    }).generate({ systemInstruction: "test", history: [], message: "test" }),
    (error: unknown) => error instanceof AppError && error.code === "AI_UNAVAILABLE",
  );
});

test("Gemini gateway maps timeout to a safe AI unavailable error", async () => {
  const gateway = createGeminiGateway({
    apiKey: "test-key",
    timeoutMs: 5,
    fetchImpl: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }),
  });
  await assert.rejects(
    gateway.generate({ systemInstruction: "test", history: [], message: "test" }),
    (error: unknown) => error instanceof AppError && error.code === "AI_UNAVAILABLE",
  );
});
