import type { NextFunction, Request, Response } from "express";
import { isValidObjectId } from "mongoose";
import * as cropService from "./crop.service.js";
import {
  cropCreateSchema,
  cropListQuerySchema,
  cropUpdateSchema,
  paginationSchema,
  parseOrThrow,
} from "./crop.validation.js";
import { HttpError } from "../../errors.js";

/**
 * Crop HTTP handlers — parse the request, call the service, send JSON.
 * All database work and business rules live in crop.service.ts; errors
 * propagate to the central handler in server.ts.
 */

/** Path param must be a valid MongoDB ObjectId (else 400 INVALID_ID). */
function requireCropId(req: Request): string {
  const raw: string | string[] | undefined = req.params.id;
  const id = typeof raw === "string" ? raw : undefined;
  if (!id || !isValidObjectId(id)) {
    throw new HttpError(400, "INVALID_ID", "Invalid crop id.");
  }
  return id;
}

/** GET /api/crops — public: active crops only (?category=… optional). */
export async function getPublicCrops(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { category } = parseOrThrow(cropListQuerySchema, req.query);
    const crops = await cropService.listActiveCrops(category);
    res.json({ crops });
  } catch (err) {
    next(err);
  }
}

/** GET /api/crops/admin — admin: all crops incl. inactive, paginated. */
export async function getAdminCrops(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { page, limit } = parseOrThrow(paginationSchema, req.query);
    const { crops, total, totalPages } = await cropService.listAllCrops(
      page,
      limit,
    );
    res.json({
      crops,
      pagination: { page, limit, total, totalPages },
    });
  } catch (err) {
    next(err);
  }
}

/** POST /api/crops — admin: create a crop (201 Created). */
export async function createCrop(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const input = parseOrThrow(cropCreateSchema, req.body);
    const crop = await cropService.createCrop(input);
    res.status(201).json({ crop });
  } catch (err) {
    next(err);
  }
}

/** PATCH /api/crops/:id — admin: partial update incl. isActive flips. */
export async function updateCrop(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const id = requireCropId(req);
    const patch = parseOrThrow(cropUpdateSchema, req.body);
    const crop = await cropService.updateCrop(id, patch);
    res.json({ crop });
  } catch (err) {
    next(err);
  }
}

/** DELETE /api/crops/:id — admin: delete unless a batch references it. */
export async function deleteCrop(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const id = requireCropId(req);
    const deleted = await cropService.deleteCrop(id);
    res.json({ deleted: true, ...deleted });
  } catch (err) {
    next(err);
  }
}
