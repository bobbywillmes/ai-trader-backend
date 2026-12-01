import { Router, type ErrorRequestHandler, type Request, type Response, type NextFunction } from "express";
import { PlatformPermission } from "../types/platform-rbac.js";
import {
  requirePermission,
  requireTradingAccountAccess,
  requireSystemOwnerAccess,
} from "../middleware/rbac.js";
import {
  acknowledgeOperationalAttentionController,
  listOperationalAttentionController,
  manualResolveOperationalAttentionController,
  operationalAttentionDetailController,
  operationalAttentionSummaryController,
  remainingExposureCloseController,
  remainingExposureClosePreviewController,
} from "../controllers/operational-attention.controller.js";
import { HttpError } from "../errors/http-error.js";
import { requireAdminAccess, requireReadOnlyAdminAccess } from "../middleware/api-key-auth.js";
import { relatedTradingViewAttentionController, positiveInt32 } from "../controllers/related-tradingview-attention.controller.js";

const router = Router();
const sanitizeReadError: ErrorRequestHandler = (error, _req, _res, next) => {
  next(error instanceof HttpError && error.statusCode < 500
    ? error
    : new HttpError(500, "Related Operational Attention is unavailable."));
};

router.get(
  "/trading-accounts/:tradingAccountId/order-intents/:orderIntentId/related",
  (_req: Request, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "no-store");
    next();
  },
  requireReadOnlyAdminAccess,
  requirePermission(PlatformPermission.TRADING_ACCOUNT_READ),
  requirePermission(PlatformPermission.OPERATIONAL_ATTENTION_READ),
  (req: Request, _res: Response, next: NextFunction) => {
    positiveInt32(req.params.tradingAccountId, "tradingAccountId");
    positiveInt32(req.params.orderIntentId, "orderIntentId");
    next();
  },
  requireTradingAccountAccess("tradingAccountId"),
  relatedTradingViewAttentionController,
  sanitizeReadError,
);

router.use(requireAdminAccess);
router.get(
  "/",
  requirePermission(PlatformPermission.OPERATIONAL_ATTENTION_READ),
  listOperationalAttentionController,
);
router.get(
  "/summary",
  requirePermission(PlatformPermission.OPERATIONAL_ATTENTION_READ),
  operationalAttentionSummaryController,
);
router.get(
  "/:id/remaining-exposure-close-preview",
  requirePermission(PlatformPermission.OPERATIONAL_ATTENTION_READ),
  remainingExposureClosePreviewController,
);
router.post(
  "/:id/remaining-exposure-close",
  requireSystemOwnerAccess,
  requirePermission(PlatformPermission.OPERATIONAL_ATTENTION_CORRECTIVE_CLOSE),
  remainingExposureCloseController,
);
router.get(
  "/:id",
  requirePermission(PlatformPermission.OPERATIONAL_ATTENTION_READ),
  operationalAttentionDetailController,
);
router.post(
  "/:id/acknowledge",
  requirePermission(PlatformPermission.OPERATIONAL_ATTENTION_ACKNOWLEDGE),
  acknowledgeOperationalAttentionController,
);
router.post(
  "/:id/manual-resolve",
  requireSystemOwnerAccess,
  requirePermission(PlatformPermission.OPERATIONAL_ATTENTION_MANUAL_RESOLVE),
  manualResolveOperationalAttentionController,
);
export default router;
