import { Crop } from "./crop.model.js";
import type { CropCategory, CropInput } from "./crop.interface.js";
import { getDb, ObjectId } from "../../db.js";
import { HttpError, isDuplicateKeyError } from "../../errors.js";

/**
 * Crop business logic. Controllers stay HTTP-only and routes stay
 * middleware-only (feature-based module pattern).
 *
 * The Batch module does not exist yet — the deletion guard queries the
 * future `batches` collection directly through the shared raw driver, so
 * a missing collection simply matches nothing. No Batch model or module
 * is created here.
 */

/** Collection the future Batch module will own (frontend mirrors it). */
const BATCHES_COLLECTION = "batches";

/** Public list: active crops only, sorted by name. */
export async function listActiveCrops(category?: CropCategory) {
  const filter = { isActive: true, ...(category ? { category } : {}) };
  return Crop.find(filter).sort({ name: 1 }).lean();
}

/** Admin list: every crop (including inactive) with pagination. */
export async function listAllCrops(page: number, limit: number) {
  const skip = (page - 1) * limit;
  const [crops, total] = await Promise.all([
    Crop.find().sort({ name: 1 }).skip(skip).limit(limit).lean(),
    Crop.countDocuments(),
  ]);
  return {
    crops,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

/** Create a crop — duplicate names are rejected with a clear error. */
export async function createCrop(input: CropInput) {
  const existing = await Crop.exists({ name: input.name });
  if (existing) {
    throw new HttpError(
      409,
      "CROP_ALREADY_EXISTS",
      `A crop named "${input.name}" already exists.`,
    );
  }
  try {
    return await Crop.create(input);
  } catch (err) {
    // Unique-index race: another request created the same name first.
    if (isDuplicateKeyError(err)) {
      throw new HttpError(
        409,
        "CROP_ALREADY_EXISTS",
        `A crop named "${input.name}" already exists.`,
      );
    }
    throw err;
  }
}

/** Update crop fields (including activate/deactivate via `isActive`). */
export async function updateCrop(id: string, patch: Partial<CropInput>) {
  const crop = await Crop.findById(id);
  if (!crop) {
    throw new HttpError(404, "CROP_NOT_FOUND", "Crop not found.");
  }

  // Renames must stay unique (excluding this very document).
  if (patch.name !== undefined && patch.name !== crop.name) {
    const duplicate = await Crop.exists({
      name: patch.name,
      _id: { $ne: crop._id },
    });
    if (duplicate) {
      throw new HttpError(
        409,
        "CROP_ALREADY_EXISTS",
        `A crop named "${patch.name}" already exists.`,
      );
    }
  }

  Object.assign(crop, patch);
  try {
    await crop.save(); // runs schema validators (required, category, URL)
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new HttpError(
        409,
        "CROP_ALREADY_EXISTS",
        `A crop named "${crop.name}" already exists.`,
      );
    }
    throw err;
  }
  return crop;
}

/**
 * Delete a crop — blocked while any batch references it. Batches are
 * expected to reference crops through `cropId`; the check matches both
 * ObjectId and string forms and is safe when the collection does not
 * exist yet (the Batch module is a later task).
 */
export async function deleteCrop(id: string) {
  const crop = await Crop.findById(id);
  if (!crop) {
    throw new HttpError(404, "CROP_NOT_FOUND", "Crop not found.");
  }

  const referenced = await batchReferencesCrop(id);
  if (referenced) {
    throw new HttpError(
      409,
      "CROP_IN_USE",
      'This crop is referenced by an existing harvest batch and cannot be deleted. Deactivate it instead by setting isActive to false.',
    );
  }

  await Crop.deleteOne({ _id: crop._id });
  return { id: String(crop._id), name: crop.name };
}

/** True when a batch document references this crop id. */
async function batchReferencesCrop(cropId: string): Promise<boolean> {
  const batches = getDb().collection(BATCHES_COLLECTION);
  const reference = await batches.findOne({
    cropId: { $in: [new ObjectId(cropId), cropId] },
  });
  return reference !== null;
}
