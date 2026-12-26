import type { NextFunction, Request, Response } from "express";
import { aiChatRequestSchema, parseOrThrow } from "./ai.validation.js";
import { askAssistant } from "./ai.service.js";

/**
 * AI HTTP handlers — parse the request, call the service, send JSON.
 * All Gemini and database-context logic lives in ai.service.ts;
 * errors propagate to the central handler in server.ts.
 */

/** POST /api/ai/chat — validated messages in, { reply } out. */
export async function postAiChat(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { messages } = parseOrThrow(aiChatRequestSchema, req.body);
    const { reply } = await askAssistant(messages);
    res.json({ reply });
  } catch (err) {
    next(err);
  }
}
