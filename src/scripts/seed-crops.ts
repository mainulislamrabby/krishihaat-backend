/**
 * Crop seed script — safe to run any number of times.
 *
 * Usage (from krishihaat-backend/):
 *   npm run seed:crops
 *
 * Behaviour:
 * - inserts a seed crop only when a crop with that exact name is missing;
 * - never overwrites existing rows (admin edits are preserved);
 * - never deactivates or deletes existing crops;
 * - repeated runs create no duplicates.
 *
 * db.ts loads dotenv/config and connects Mongoose to the shared
 * `krishihaat` database (same one Better Auth uses).
 */
import { connectMongoose, closeMongoose } from "../db.js";
import { Crop } from "../modules/crop/crop.model.js";
import type { CropInput } from "../modules/crop/crop.interface.js";

const SEED_CROPS: CropInput[] = [
  {
    name: "Himsagar Mango",
    category: "Fruit",
    image:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/7/74/Mangos_-_single_and_halved.jpg/960px-Mangos_-_single_and_halved.jpg",
    season: "Summer (May – July)",
    description:
      "Fibreless, intensely sweet mango from the Rajshahi orchards, picked tree-ripened and packed the same day it is harvested.",
  },
  {
    name: "Langra Mango",
    category: "Fruit",
    image:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/1/16/Vikramshila_Agrovet_2_Langra_Mango_farm%2C_Mathurapur%2C_Bhagalpur_Bihar.JPG/960px-Vikramshila_Agrovet_2_Langra_Mango_farm%2C_Mathurapur%2C_Bhagalpur_Bihar.JPG",
    season: "Summer (June – August)",
    description:
      "The classic green-skinned Langra mango — tangy when firm, honey-sweet when fully ripe, grown in the calcareous soils of the northwest.",
  },
  {
    name: "Lychee",
    category: "Fruit",
    image:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/4/46/Litchi_chinensis_fruits.JPG/960px-Litchi_chinensis_fruits.JPG",
    season: "Early summer (May – June)",
    description:
      "Juicy red-pink lychee from Dinajpur orchards, harvested early in the morning and cooled immediately to keep the flesh crisp.",
  },
  {
    name: "Chinigura Rice",
    category: "Rice & Grain",
    image:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/0/0a/20201102.Hengnan.Hybrid_rice_Sanyou-1.6.jpg/960px-20201102.Hengnan.Hybrid_rice_Sanyou-1.6.jpg",
    season: "Winter (December – January)",
    description:
      "Aromatic small-grain Chinigura paddy, sun-dried and milled to order without chemical ripeners so the rice arrives freshly processed.",
  },
  {
    name: "Sundarbans Honey",
    category: "Honey & Dairy",
    image:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/c/cc/Runny_hunny.jpg/960px-Runny_hunny.jpg",
    season: "Spring (March – May)",
    description:
      "Raw multiflora honey gathered from mangrove-edge hives by traditional collectors, strained once and never heated or blended.",
  },
  {
    name: "Green Chili",
    category: "Vegetable",
    image:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/5/50/Madame_Jeanette_and_other_chillies.jpg/960px-Madame_Jeanette_and_other_chillies.jpg",
    season: "Monsoon (June – October)",
    description:
      "Fresh green chilies with a clean, sharp heat, picked through the monsoon and delivered within a day of harvest.",
  },
  {
    name: "Potato",
    category: "Vegetable",
    image:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Patates.jpg/960px-Patates.jpg",
    season: "Winter (November – March)",
    description:
      "Firm, light-skinned potatoes from Rangpur's irrigated fields, field-cured and graded before being packed for delivery.",
  },
  {
    name: "Rui Fish",
    category: "Fish",
    image:
      "https://upload.wikimedia.org/wikipedia/commons/thumb/e/e0/Rohu_at_Giant_Hypermarket_Kota_Damansara_20230203_105829.jpg/960px-Rohu_at_Giant_Hypermarket_Kota_Damansara_20230203_105829.jpg",
    season: "Monsoon (June – September)",
    description:
      "Freshwater Rui from northern ponds and rivers — firm, white-fleshed and cleaned to order for the market.",
  },
];

async function seed(): Promise<void> {
  await connectMongoose();
  let created = 0;
  let skipped = 0;
  try {
    for (const crop of SEED_CROPS) {
      const exists = await Crop.exists({ name: crop.name });
      if (exists) {
        // Already present — never overwrite admin edits, never duplicate.
        skipped += 1;
        continue;
      }
      await Crop.create(crop);
      created += 1;
      console.log(`  + created: ${crop.name}`);
    }
    const total = await Crop.countDocuments();
    console.log(
      `Seed complete. created=${created} skipped=${skipped} totalCrops=${total}`,
    );
  } finally {
    await closeMongoose();
  }
}

seed().catch((err: unknown) => {
  console.error("Seed failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
