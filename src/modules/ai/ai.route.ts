import { Router } from "express";
import { verifyToken } from "../../middleware/auth.js";
import { postAiChat } from "./ai.controller.js";

/**
 * AI assistant endpoints.
 *
 *   POST /api/ai/chat — send conversation messages, receive a reply
 *
 * Requires an authenticated user of ANY role (buyer, operator or
 * admin): `verifyToken` only, per the assistant's general-audience
 * navbar placement. Identity comes solely from the verified JWT —
 * never from the request body.
 */
const router = Router();

router.post("/chat", verifyToken, postAiChat);

export default router;
