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

/** One active crop included in the live catalog context. */
export interface AiCropContext {
  name: string;
  category: string;
  season: string;
  description: string;
}

/** One open batch included in the live catalog context. */
export interface AiBatchContext {
  title: string;
  cropName: string;
  category: string;
  district: string;
  /** ISO-8601 harvest date. */
  harvestDate: string;
  pricePerKg: number;
  minOrderKg: number;
  availableKg: number;
  deliveryCharge: number;
  status: string;
}

/**
 * Live catalog snapshot fetched server-side per request. Contains
 * ONLY public listing fields — never operator emails, user details,
 * orders or payments.
 */
export interface AiCatalogContext {
  crops: AiCropContext[];
  batches: AiBatchContext[];
}
