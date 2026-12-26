import { z } from "zod";
import { parseOrThrow } from "../crop/crop.validation.js";
import {
  AI_MAX_MESSAGE_CONTENT_CHARS,
  AI_MAX_MESSAGES,
  AI_MAX_TOTAL_CONTENT_CHARS,
  AI_MESSAGE_ROLES,
} from "./ai.model.js";

/**
 * Request validation for the AI module (zod).
 *
 * Reuses the shared `parseOrThrow` (400 INVALID_INPUT, central
 * handler) used by the crop/batch/order modules.
 *
 * Strict objects reject unexpected properties: clients can never
 * supply a system instruction, database context, identity or any
 * other field — only conversation messages are accepted.
 */
const aiMessageSchema = z.strictObject({
  role: z.enum(AI_MESSAGE_ROLES, {
    error: 'Role must be "user" or "assistant".',
  }),
  content: z
    .string({ error: "Message content is required." })
    .trim()
    .min(1, { message: "Message content must not be empty." })
    .max(AI_MAX_MESSAGE_CONTENT_CHARS, {
      message: `Message content must be ${AI_MAX_MESSAGE_CONTENT_CHARS} characters or fewer.`,
    }),
});

/** POST /api/ai/chat body: { messages: [...] } and nothing else. */
export const aiChatRequestSchema = z
  .strictObject({
    messages: z
      .array(aiMessageSchema)
      .min(1, { message: "At least one message is required." })
      .max(AI_MAX_MESSAGES, {
        message: `At most ${AI_MAX_MESSAGES} messages are allowed per request.`,
      }),
  })
  .superRefine((body, ctx) => {
    const last = body.messages[body.messages.length - 1];
    if (last?.role !== "user") {
      ctx.addIssue({
        code: "custom",
        path: ["messages", body.messages.length - 1, "role"],
        message: "The last message must be from the user.",
      });
    }
    const totalChars = body.messages.reduce(
      (sum, message) => sum + message.content.length,
      0,
    );
    if (totalChars > AI_MAX_TOTAL_CONTENT_CHARS) {
      ctx.addIssue({
        code: "custom",
        path: ["messages"],
        message: `Messages must total ${AI_MAX_TOTAL_CONTENT_CHARS} characters or fewer.`,
      });
    }
  });

export { parseOrThrow };
