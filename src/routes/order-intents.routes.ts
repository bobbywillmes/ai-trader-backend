import { Router } from 'express';
import {
  orderIntentByIdController,
  orderIntentHistoryController,
  orderIntentOperationalEvidenceController,
  orderIntentTradingViewRecoveryController,
  orderIntentsController
} from '../controllers/order-intents.controller.js';
import { requirePermission, requireSystemOwnerAccess, requireTradingAccountAccess } from '../middleware/rbac.js';
import { PlatformPermission } from '../types/platform-rbac.js';
import { HttpError } from '../errors/http-error.js';
import { requireAdminAccess, requireReadOnlyAdminAccess } from '../middleware/api-key-auth.js';

const router = Router();

router.get(
  '/trading-accounts/:tradingAccountId/:orderIntentId/tradingview-recovery',
  (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  },
  requireReadOnlyAdminAccess,
  requirePermission(PlatformPermission.TRADING_ACCOUNT_READ),
  (req, _res, next) => {
    for (const field of ['tradingAccountId', 'orderIntentId'] as const) {
      const value = req.params[field];
      if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 2_147_483_647) {
        throw new HttpError(400, `${field} must be a positive 32-bit integer.`);
      }
    }
    next();
  },
  requireTradingAccountAccess('tradingAccountId'),
  orderIntentTradingViewRecoveryController,
);
router.use(requireAdminAccess);
router.get('/', requireSystemOwnerAccess, orderIntentsController);
router.get('/history', requirePermission(PlatformPermission.TRADING_ACCOUNT_READ), orderIntentHistoryController);
router.get('/:orderIntentId/operational-evidence', requirePermission(PlatformPermission.TRADING_ACCOUNT_READ), orderIntentOperationalEvidenceController);
router.get('/:id', requireSystemOwnerAccess, orderIntentByIdController);

export default router;
