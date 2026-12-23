import { AppError } from "../../utils/AppError";

export interface AiHistoryMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface AiChatInput {
  readonly message: string;
  readonly history: readonly AiHistoryMessage[];
}

const MAX_MESSAGE_LENGTH = 2_000;
const MAX_HISTORY_TURNS = 12;
const MAX_TOTAL_PROMPT_LENGTH = 8_000;

function validation(field: string, issue: string): AppError {
  return new AppError(400, "The AI chat request is invalid.", true, {
    code: "VALIDATION_ERROR",
    details: [{ field, issue }],
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAiChatInput(input: unknown): AiChatInput {
  if (!isRecord(input)) throw validation("body", "Must be a JSON object.");
  if (Object.keys(input).some((key) => key !== "message" && key !== "history")) {
    throw validation("body", "Only message and history are supported.");
  }
  if (typeof input.message !== "string") throw validation("message", "Must be a string.");
  const message = input.message.trim();
  if (message.length === 0) throw validation("message", "Must not be empty.");
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw validation("message", `Must contain at most ${MAX_MESSAGE_LENGTH} characters.`);
  }
  if (input.history !== undefined && !Array.isArray(input.history)) {
    throw validation("history", "Must be an array.");
  }
  const rawHistory = input.history ?? [];
  if (rawHistory.length > MAX_HISTORY_TURNS) {
    throw validation("history", `Must contain at most ${MAX_HISTORY_TURNS} previous turns.`);
  }

  const history: AiHistoryMessage[] = [];
  for (let index = 0; index < rawHistory.length; index += 1) {
    const item = rawHistory[index];
    if (!isRecord(item) || Object.keys(item).some((key) => key !== "role" && key !== "content")) {
      throw validation(`history.${index}`, "Must contain only role and content.");
    }
    if (item.role !== "user" && item.role !== "assistant") {
      throw validation(`history.${index}.role`, "Must be user or assistant.");
    }
    if (typeof item.content !== "string") {
      throw validation(`history.${index}.content`, "Must be a string.");
    }
    const content = item.content.trim();
    if (content.length === 0) {
      throw validation(`history.${index}.content`, "Must not be empty.");
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      throw validation(`history.${index}.content`, `Must contain at most ${MAX_MESSAGE_LENGTH} characters.`);
    }
    if (index > 0 && rawHistory[index - 1] !== null &&
        isRecord(rawHistory[index - 1]) &&
        rawHistory[index - 1].role === item.role) {
      throw validation("history", "Conversation roles must alternate.");
    }
    if (index === 0 && item.role !== "user") {
      throw validation("history", "The first history turn must be from user.");
    }
    history.push({ role: item.role, content });
  }

  const totalLength =
    message.length + history.reduce((total, item) => total + item.content.length, 0);
  if (totalLength > MAX_TOTAL_PROMPT_LENGTH) {
    throw validation("body", `The total prompt must contain at most ${MAX_TOTAL_PROMPT_LENGTH} characters.`);
  }
  return { message, history };
}
