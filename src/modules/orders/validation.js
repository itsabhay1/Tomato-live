import { z } from 'zod';
import { HttpError } from '../../errors.js';
import { states } from './state-machine.js';

const text = max => z.string().trim().min(1).max(max)
  .refine(value => value.isWellFormed() && !value.includes('\0'));
// Exclude commas so repeated headers merged by Node cannot masquerade as a single key.
export const keySchema = z.string().min(1).max(128).regex(/^(?!.*,)[!-~]+$/);
export const itemSchema = z.strictObject({
  name: text(200),
  quantity: z.int32().positive(),
  unit_price: z.int32().nonnegative(),
});
export const createSchema = z.strictObject({
  restaurant_id: z.uuid().toLowerCase(),
  items: z.array(itemSchema).min(1),
  delivery_lat: z.number().min(-90).max(90),
  delivery_lng: z.number().min(-180).max(180),
});
export const statusSchema = z.union([
  z.strictObject({ status: z.literal('CANCELLED'), reason: text(500) }),
  z.strictObject({ status: z.enum(states.filter(value => value !== 'CANCELLED')) }),
]);

export function totalMinor(items) {
  let total = 0;
  for (const { quantity, unit_price } of items) {
    // Check before multiplication so even the intermediate values fit int4.
    if (unit_price > Math.floor((2147483647 - total) / quantity)) {
      throw new HttpError(400, 'TOTAL_OVERFLOW');
    }
    total += quantity * unit_price;
  }
  return total;
}
