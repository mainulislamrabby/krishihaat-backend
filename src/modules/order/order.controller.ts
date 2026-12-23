import type { NextFunction, Request, Response } from "express";
import * as orderService from "./order.service.js";
import {
  orderCreateSchema,
  paginationSchema,
  parseOrThrow,
  rejectServerManagedFields,
} from "./order.validation.js";

/**
 * Order HTTP handlers — HTTP only. Identity comes from `req.user`
 * (verified JWT, attached by middleware) — never from bodies/URLs.
 */

function requireParamId(req: Request): string {
  const raw: string | string[] | undefined = req.params.id;
  return typeof raw === "string" ? raw : "";
}

/** POST /api/orders — authenticated buyer creates a pending/unpaid order. */
export async function createOrder(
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
    rejectServerManagedFields(req.body);
    const input = parseOrThrow(orderCreateSchema, req.body);
    const result = await orderService.createOrder(identity.id, input);
    res.status(201).json({
      success: true,
      message: "Payment initialized",
      data: {
        orderId: String(result.order._id),
        gatewayUrl: result.gatewayUrl,
      },
    });
  } catch (err) {
    next(err);
  }
}

/** GET /api/orders/my-orders — buyer's own orders. */
export async function listMyOrders(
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
    const { page, limit } = parseOrThrow(paginationSchema, req.query);
    const result = await orderService.listBuyerOrders(identity.id, { page, limit });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

/** GET /api/orders/my-orders/:id — a single buyer-owned order. */
export async function getMyOrder(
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
    const order = await orderService.getBuyerOrder(identity.id, requireParamId(req));
    res.json({ order });
  } catch (err) {
    next(err);
  }
}

/** GET /api/orders/operator/my-orders — orders for the operator's batches. */
export async function listOperatorOrders(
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
    const { page, limit } = parseOrThrow(paginationSchema, req.query);
    const result = await orderService.listOperatorOrders(identity.id, { page, limit });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

/** GET /api/orders/operator/my-orders/:id — one operator-owned order. */
export async function getOperatorOrder(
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
    const order = await orderService.getOperatorOrder(
      identity.id,
      requireParamId(req),
    );
    res.json({ order });
  } catch (err) {
    next(err);
  }
}
