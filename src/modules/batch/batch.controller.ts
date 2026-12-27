import type { NextFunction, Request, Response } from "express";
import * as batchService from "./batch.service.js";
import {
  batchCreateSchema,
  batchListQuerySchema,
  batchStatusSchema,
  batchUpdateSchema,
  parseOrThrow,
  rejectServerManagedFields,
} from "./batch.validation.js";

/**
 * Batch HTTP handlers — parse the request, call the service, send JSON.
 * All database work and business rules live in batch.service.ts; errors
 * propagate to the central handler in server.ts.
 *
 * Operator identity comes from `req.user` (set by verifyToken from the
 * verified JWT only) — never from bodies, query strings or URLs.
 */

function requireBatchIdParam(req: Request): string {
  const raw: string | string[] | undefined = req.params.id;
  // Missing/odd params become "" and the service's `requireBatchId`
  // turns that into a consistent 400 INVALID_ID.
  return typeof raw === "string" ? raw : "";
}

/** GET /api/batches — public: paginated open batches with search/filter/sort. */
export async function getPublicBatches(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const query = parseOrThrow(batchListQuerySchema, req.query);
    const page = await batchService.listOpenBatches(query);
    res.json(page);
  } catch (err) {
    next(err);
  }
}

/** GET /api/batches/options — public: open-only filter dropdown metadata. */
export async function getPublicBatchOptions(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.json(await batchService.getOpenBatchOptions());
  } catch (err) {
    next(err);
  }
}

/** GET /api/batches/:id — public: a single open batch (404 otherwise). */
export async function getPublicBatch(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const raw: string | string[] | undefined = req.params.id;
    const id = typeof raw === "string" ? raw : "";
    const batch = await batchService.getOpenBatch(id);
    res.json({ batch });
  } catch (err) {
    next(err);
  }}

/** GET /api/batches/operator/my-batches — the operator's own listings. */
export async function listMyBatches(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      res
        .status(401)
        .json({ error: "UNAUTHORIZED", message: "Authentication required." });
      return;
    }
    const batches = await batchService.listOperatorBatches(identity.id);
    res.json({ batches });
  } catch (err) {
    next(err);
  }
}

/** GET /api/batches/operator/my-batches/:id — one owned batch. */
export async function getMyBatch(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      res
        .status(401)
        .json({ error: "UNAUTHORIZED", message: "Authentication required." });
      return;
    }
    const batch = await batchService.getOperatorBatch(
      identity.id,
      requireBatchIdParam(req),
    );
    res.json({ batch });
  } catch (err) {
    next(err);
  }
}

/** POST /api/batches — verified operator creates a batch (201). */
export async function createBatch(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      res
        .status(401)
        .json({ error: "UNAUTHORIZED", message: "Authentication required." });
      return;
    }
    rejectServerManagedFields(req.body);
    const input = parseOrThrow(batchCreateSchema, req.body);
    const batch = await batchService.createBatch(identity.id, input);
    res.status(201).json({ batch });
  } catch (err) {
    next(err);
  }
}

/** PATCH /api/batches/operator/my-batches/:id — edit an open batch. */
export async function updateMyBatch(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      res
        .status(401)
        .json({ error: "UNAUTHORIZED", message: "Authentication required." });
      return;
    }
    rejectServerManagedFields(req.body);
    const patch = parseOrThrow(batchUpdateSchema, req.body);
    const batch = await batchService.updateBatch(
      identity.id,
      requireBatchIdParam(req),
      patch,
    );
    res.json({ batch });
  } catch (err) {
    next(err);
  }
}

/** DELETE /api/batches/operator/my-batches/:id — delete an open batch. */
export async function deleteMyBatch(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      res
        .status(401)
        .json({ error: "UNAUTHORIZED", message: "Authentication required." });
      return;
    }
    const deleted = await batchService.deleteBatch(
      identity.id,
      requireBatchIdParam(req),
    );
    res.json({ deleted: true, ...deleted });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/batches/operator/my-batches/:id/status — controlled
 * transition (open → dispatched | cancelled, dispatched → delivered).
 */
export async function changeMyBatchStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const identity = req.user;
    if (!identity) {
      res
        .status(401)
        .json({ error: "UNAUTHORIZED", message: "Authentication required." });
      return;
    }
    const { status } = parseOrThrow(batchStatusSchema, req.body);
    const batch = await batchService.changeBatchStatus(
      identity.id,
      requireBatchIdParam(req),
      status,
    );
    res.json({ batch });
  } catch (err) {
    next(err);
  }
}
