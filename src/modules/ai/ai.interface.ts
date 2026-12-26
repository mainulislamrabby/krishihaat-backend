import type { AiChatRole } from "./ai.model.js";

/**
 * AI assistant types.
 *
 * The assistant is stateless: the client sends the conversation
 * history it holds in memory with every request and the server
 * keeps nothing between requests (no AI collection — see
 * ai.model.ts). Clients may only send messages; system instructions
 * and database context are always server-derived.
 */

export type { AiChatRole };

/** One conversation message accepted from the client. */
export interface AiChatMessage {
  role: AiChatRole;
  content: string;
}

/** POST /api/ai/chat request body — messages only, nothing else. */
export interface AiChatRequest {
  /** 1–10 messages; the last one must be the user's latest message. */
  messages: AiChatMessage[];
}

/** POST /api/ai/chat success response. */
export interface AiChatResponse {
  reply: string;
}
