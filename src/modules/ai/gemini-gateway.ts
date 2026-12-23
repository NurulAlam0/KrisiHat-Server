import { env } from "../../config/env";
import { AppError } from "../../utils/AppError";

export interface GeminiPrompt {
  readonly systemInstruction: string;
  readonly history: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
  readonly message: string;
}

export interface GeminiGateway {
  generate(prompt: GeminiPrompt): Promise<string>;
}

function aiUnavailable(code: string, message: string): AppError {
  return new AppError(503, message, true, { code });
}

export function createGeminiGateway(
  dependencies: {
    readonly apiKey?: string;
    readonly model?: string;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  } = {},
): GeminiGateway {
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const timeoutMs = dependencies.timeoutMs ?? 20_000;
  return {
    async generate(prompt): Promise<string> {
      const apiKey = dependencies.apiKey ?? env.GEMINI_API_KEY;
      if (apiKey === undefined || apiKey.length === 0) {
        throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant is unavailable because Gemini is not configured.");
      }
      const model = dependencies.model ?? env.GEMINI_MODEL;
      const modelPath = encodeURIComponent(model);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(
          `https://generativelanguage.googleapis.com/v1beta/models/${modelPath}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            body: JSON.stringify({
              systemInstruction: {
                parts: [{ text: prompt.systemInstruction }],
              },
              contents: [
                ...prompt.history.map((item) => ({
                  role: item.role === "assistant" ? "model" : "user",
                  parts: [{ text: item.content }],
                })),
                {
                  role: "user",
                  parts: [{ text: prompt.message }],
                },
              ],
              generationConfig: {
                temperature: 0.2,
                maxOutputTokens: 800,
              },
            }),
            signal: controller.signal,
          },
        );
        if (!response.ok) {
          if (response.status === 429) {
            throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant quota is temporarily unavailable.");
          }
          if (response.status >= 500 || response.status === 408) {
            throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant is temporarily unavailable.");
          }
          throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant could not complete the request.");
        }
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant returned an invalid response.");
        }
        if (
          typeof payload !== "object" ||
          payload === null ||
          !("candidates" in payload) ||
          !Array.isArray(payload.candidates) ||
          payload.candidates.length === 0
        ) {
          throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant returned an invalid response.");
        }
        const candidate = payload.candidates[0];
        if (
          typeof candidate !== "object" ||
          candidate === null ||
          !("content" in candidate) ||
          typeof candidate.content !== "object" ||
          candidate.content === null ||
          !("parts" in candidate.content) ||
          !Array.isArray(candidate.content.parts)
        ) {
          throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant returned an invalid response.");
        }
        const text = candidate.content.parts
          .map((part: unknown) =>
            typeof part === "object" && part !== null && "text" in part &&
            typeof part.text === "string"
              ? part.text
              : "",
          )
          .join("")
          .trim();
        if (text.length === 0) {
          throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant returned an empty response.");
        }
        return text.slice(0, 8_000);
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (error instanceof DOMException && error.name === "AbortError") {
          throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant timed out.");
        }
        if (error instanceof Error && error.name === "AbortError") {
          throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant timed out.");
        }
        throw aiUnavailable("AI_UNAVAILABLE", "AI Assistant is temporarily unavailable.");
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
