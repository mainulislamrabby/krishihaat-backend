import type { NextFunction, Request, Response } from "express";
import * as adminService from "./admin.service.js";
import {
  adminBatchesQuerySchema,
  adminPaymentsQuerySchema,
  adminStatsQuerySchema,
  adminUsersQuerySchema,
  parseOrThrow,
  verifyOperatorSchema,
} from "./admin.validation.js";
import { HttpError } from "../../errors.js";

/**
 * Admin HTTP handlers - parse/validate requests, delegate to admin.service,
 * send JSON. `req.user` is set by verifyToken + verifyAdmin only.
 */

export async function getAdminStats(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { months } = parseOrThrow(adminStatsQuerySchema, req.query);
    res.json(await adminService.getAdminStats(months));
  } catch (err) {
    next(err);
  }
}

export async function listAdminUsers(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = parseOrThrow(adminUsersQuerySchema, req.query);
    res.json(await adminService.listAdminUsers(query));
  } catch (err) {
    next(err);
  }
}

export async function setOperatorVerification(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      throw new HttpError(401, "UNAUTHORIZED", "Authentication required.");
    }
    const rawId: string | string[] | undefined = req.params.id;
    const id = typeof rawId === "string" ? rawId : "";
    const { isVerified } = parseOrThrow(verifyOperatorSchema, req.body);
    const user = await adminService.setOperatorVerification(
      identity.id,
      id,
      isVerified,
    );
    res.json({ user });
  } catch (err) {
    next(err);
  }
}

export async function listAdminBatches(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = parseOrThrow(adminBatchesQuerySchema, req.query);
    res.json(await adminService.listAdminBatches(query));
  } catch (err) {
    next(err);
  }
}

export async function listAdminPayments(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = parseOrThrow(adminPaymentsQuerySchema, req.query);
    res.json(await adminService.listAdminPayments(query));
  } catch (err) {
    next(err);
  }
}
