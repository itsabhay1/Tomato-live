import { z } from 'zod';
import { HttpError } from '../../errors.js';

export const paymentSchema = z.strictObject({
  id: z.string().min(1).max(128).refine(value =>
    value.isWellFormed() && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)),
  type: z.literal('payment.succeeded'),
  data: z.strictObject({ order_id: z.uuid(), amount: z.int32().nonnegative() }),
});

export function parsePayment(raw) {
  let input;
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    input = JSON.parse(json, (key, value, context) => {
      // An amount like 50000.000000000001 can round to an integer in JavaScript.
      if (key === 'amount' && typeof value === 'number' && !/^[0-9]+$/.test(context.source)) return null;
      return value;
    });
  } catch {
    throw new HttpError(400, 'INVALID_JSON');
  }
  if (typeof input?.type === 'string' && input.type !== 'payment.succeeded') {
    throw new HttpError(400, 'UNSUPPORTED_EVENT_TYPE');
  }
  const parsed = paymentSchema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, 'INVALID_REQUEST');
  return parsed.data;
}
