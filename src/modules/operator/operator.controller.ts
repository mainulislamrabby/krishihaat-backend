import type { NextFunction, Request, Response } from "express";
import * as operatorService from "./operator.service.js";

export async function getOperatorStats(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "Authentication required." });
      return;
    }
    const stats = await operatorService.getOperatorStats(identity.id);
    res.json({ stats });
  } catch (err) {
    next(err);
  }
}
