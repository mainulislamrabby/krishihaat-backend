/// <reference path="./types/express.d.ts" />
/// <reference path="./types/sslcommerz-lts.d.ts" />
import "dotenv/config";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cors from "cors";
import authRoutes from "./routes/auth.js";
import cropRoutes from "./modules/crop/crop.route.js";
import batchRoutes from "./modules/batch/batch.route.js";
import orderRoutes from "./modules/order/order.route.js";
import paymentRoutes from "./modules/payment/payment.route.js";
import operatorRoutes from "./modules/operator/operator.route.js";
import adminRoutes from "./modules/admin/admin.route.js";
import aiRoutes from "./modules/ai/ai.route.js";
import { connectMongoose } from "./db.js";
import { normalizeError } from "./errors.js";

const app: Express = express();

const PORT: number = Number(process.env.PORT) || 5000;
const HOST: string = process.env.HOST || "0.0.0.0";
const CORS_ORIGIN: string | undefined = process.env.CORS_ORIGIN;

app.use(express.json());
app.use("/api/payments", express.urlencoded({ extended: true }));

// Allow the Next.js frontend origin + the Authorization header used for
// Bearer JWTs. Unconfigured â†’ reflect the request origin (dev fallback).
app.use(
  cors({
    origin: CORS_ORIGIN || true,
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);

app.get("/", (req: Request, res: Response) => {
  res.send("KrishiHaat backend is running. See /api for endpoints.");
});

// Auth + role endpoints (JWT-protected; see src/middleware/auth.ts).
app.use("/api/auth", authRoutes);

// Crop master data â€” public list + admin CRUD
// (see src/modules/crop/; admin routes use verifyToken â†’ verifyAdmin).
app.use("/api/crops", cropRoutes);

// Harvest batches â€” public open listings + verified-operator management
// (see src/modules/batch/; ownership is enforced in the service against
// the authenticated user id from Task 10's middleware).
app.use("/api/batches", batchRoutes);

// Orders â€” buyer placement + buyer/operator own-order reads
// (see src/modules/order/; server derives identity/snapshots/pricing).
app.use("/api/orders", orderRoutes);

// Payment history (buyer) — Task 14, Step 2 (model foundation only).
app.use("/api/payments", paymentRoutes);

// Operator dashboard stats (Task 18) - verified by JWT + operator role.
app.use("/api/operator", operatorRoutes);

// Admin dashboard endpoints (Task 19) - verified by JWT + admin role.
app.use("/api/admin", adminRoutes);


// AI assistant (Task 15) - authenticated users of any role
// (see src/modules/ai/; verifyToken only, no conversation storage).
app.use("/api/ai", aiRoutes);

// JSON 404 for unknown API routes.
app.use("/api", (req: Request, res: Response) => {
  res.status(404).json({ error: "NOT_FOUND", message: "Endpoint not found." });
});

// Central JSON error handler â€” maps known errors (HttpError, Mongoose
// validation/cast, duplicate keys) to consistent JSON and falls back to a
// generic 500. Never expose internals, secrets or token details.
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const mapped = normalizeError(err);
  if (mapped) {
    res
      .status(mapped.status)
      .json({ error: mapped.code, message: mapped.message });
    return;
  }
  // Log a short message only (no request bodies, tokens or keys).
  console.error("Unhandled error:", err instanceof Error ? err.message : err);
  res.status(500).json({
    error: "INTERNAL_ERROR",
    message: "Something went wrong. Please try again.",
  });
});

async function start(): Promise<void> {
  // Mongoose powers the feature-module models (crop) on the same database
  // the raw driver already uses for auth reads.
  await connectMongoose();
  app.listen(PORT, HOST, () => {
    // Log non-sensitive startup info only â€” never log secrets.
    console.log(
      `KrishiHaat backend listening on http://${HOST}:${PORT} [${process.env.NODE_ENV ?? "development"}]`,
    );
  });
}

start().catch((err: unknown) => {
  console.error(
    "Failed to start server:",
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
});

