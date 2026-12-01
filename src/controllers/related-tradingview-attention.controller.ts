import type { Request, Response } from 'express';
import { HttpError } from '../errors/http-error.js';
import { listRelatedTradingViewAttention } from '../services/tradingview-related-attention-query.service.js';

export function positiveInt32(value: unknown, field: string) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 2_147_483_647) {
    throw new HttpError(400, `${field} must be a positive 32-bit integer.`);
  }
  return Number(value);
}

export async function relatedTradingViewAttentionController(req: Request, res: Response) {
  const tradingAccountId = res.locals.authorizedTradingAccountId;
  if (tradingAccountId === undefined) throw new HttpError(403, 'Access to this trading account is not permitted.');
  const orderIntentId = Number(req.params.orderIntentId);
  const pageSize = req.query.pageSize === undefined ? 25 : positiveInt32(req.query.pageSize, 'pageSize');
  if (pageSize > 100) throw new HttpError(400, 'pageSize must be at most 100.');
  const beforeId = req.query.beforeId === undefined ? null : positiveInt32(req.query.beforeId, 'beforeId');
  const result = await listRelatedTradingViewAttention(tradingAccountId, orderIntentId, pageSize, beforeId);
  if (!result) throw new HttpError(404, 'TradingView PAPER entry OrderIntent was not found.');
  res.json(result);
}
