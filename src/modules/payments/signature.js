import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../../errors.js';

export const signaturePattern = /^t=([1-9][0-9]{0,11}),v1=([a-fA-F0-9]{64})$/;

export function verifySignature(header, raw, env) {
  const secret = env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) throw new HttpError(503, 'WEBHOOK_NOT_CONFIGURED');
  const match = signaturePattern.exec(header ?? '');
  if (!match) throw new HttpError(401, 'INVALID_WEBHOOK_SIGNATURE');
  const [, timestamp, hex] = match;
  const expected = createHmac('sha256', secret).update(timestamp + '.').update(raw).digest();
  const supplied = Buffer.from(hex, 'hex');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new HttpError(401, 'INVALID_WEBHOOK_SIGNATURE');
  }
  const skew = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!(skew <= env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS)) {
    throw new HttpError(401, 'INVALID_WEBHOOK_TIMESTAMP');
  }
}
