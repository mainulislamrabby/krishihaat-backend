/**
 * AI assistant constants and roles.
 *
 * Persistence-free by design: this file contains ONLY types and
 * constants. It registers NO Mongoose model, defines NO schema and
 * creates NO indexes — so no MongoDB collection is ever created for
 * AI conversations (KrishiHaat has exactly five application
 * collections: user, crops, batches, orders, payments). Conversation
 * history is held client-side and sent statelessly per request.
 */

/** Roles a client may send. A client-supplied "system" role is rejected. */
export const AI_MESSAGE_ROLES = ["user", "assistant"] as const;

export type AiChatRole = (typeof AI_MESSAGE_ROLES)[number];

/** Maximum messages accepted per chat request. */
export const AI_MAX_MESSAGES = 10;

/** Maximum characters per message (after trimming). */
export const AI_MAX_MESSAGE_CONTENT_CHARS = 2_000;

/** Maximum total characters across all messages in one request. */
export const AI_MAX_TOTAL_CONTENT_CHARS = 10_000;

/** Maximum active crops included in the live catalog context. */
export const AI_MAX_CONTEXT_CROPS = 100;

/** Maximum open batches included in the live catalog context. */
export const AI_MAX_CONTEXT_BATCHES = 20;

/** Crop descriptions are truncated to this length in the context. */
export const AI_CONTEXT_DESCRIPTION_CHARS = 200;
