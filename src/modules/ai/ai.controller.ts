import type { NextFunction, Request, Response } from "express";
import { aiChatRequestSchema, parseOrThrow } from "./ai.validation.js";
import { HttpError } from "../../errors.js";

/**
 * AI HTTP handlers — parse the request, call the service, send JSON.
 *
 * Step 1 scaffold: validation and routing are wired, but the Gemini
 * service is not implemented yet, so the handler honestly reports
 * that the assistant is unavailable instead of returning a fake
 * reply. The service call replaces the 501 below in the next step.
 */

/** POST /api/ai/chat — validated; Gemini service lands in Step 2. */
export async function postAiChat(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    parseOrThrow(aiChatRequestSchema, req.body);
    throw new HttpError(
      501,
      "AI_NOT_IMPLEMENTED",
      "The AI assistant is not available yet. Please try again later.",
    );
  } catch (err) {
    next(err);
  }
}
