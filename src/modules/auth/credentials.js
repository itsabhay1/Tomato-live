import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { HttpError } from '../../errors.js';

export const roles = ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'];
const password = z.string().min(12).max(72).refine(value =>
  value.isWellFormed() && [...value].length >= 12 && Buffer.byteLength(value) <= 72);
export const name = z.string().trim().min(1).max(120).refine(value =>
  value.isWellFormed() && !value.includes('\0'));
export const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const login = z.strictObject({ email, password });
export const registration = login.extend({ name });

export function validate(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) throw new HttpError(400, 'INVALID_REQUEST');
  return result.data;
}

export function hashPassword(value, env) {
  return bcrypt.hash(validate(password, value), env.BCRYPT_ROUNDS);
}

// One random, unrecoverable credential per cost per process. Never retain its plaintext.
const inaccessible = new Map();
export function inaccessibleHash(env) {
  const cost = env.BCRYPT_ROUNDS;
  if (!inaccessible.has(cost)) {
    inaccessible.set(cost, hashPassword(randomBytes(48).toString('base64url'), env));
  }
  return inaccessible.get(cost);
}

export async function verifyPassword(value, hash, env) {
  const fallback = await inaccessibleHash(env);
  const matches = await bcrypt.compare(validate(password, value), hash ?? fallback);
  return Boolean(hash && matches);
}

const identity = z.strictObject({
  sub: z.uuid(), role: z.enum(roles), profile_id: z.uuid().nullable(),
});
const consistent = actor => (actor.role === 'ADMIN') === (actor.profile_id === null);
const claims = identity.extend({
  iss: z.string(), aud: z.string(), iat: z.int().positive(), exp: z.int().positive(),
}).refine(consistent);

export function signToken(user, env) {
  const payload = validate(identity.refine(consistent), {
    sub: user.id, role: user.role, profile_id: user.profile_id,
  });
  return jwt.sign(payload, env.JWT_SECRET, {
    algorithm: 'HS256', issuer: env.JWT_ISSUER, audience: env.JWT_AUDIENCE,
    expiresIn: env.JWT_EXPIRES_IN,
  });
}

export function verifyToken(token, env) {
  try {
    const payload = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'], issuer: env.JWT_ISSUER, audience: env.JWT_AUDIENCE,
    });
    const data = claims.parse(payload);
    if (data.iat <= Math.floor(Date.now() / 1000) && data.exp > data.iat &&
        data.exp - data.iat <= env.JWT_EXPIRES_IN) return data;
  } catch {
    // All signature, expiry and shape failures share one public response.
  }
  throw new HttpError(401, 'UNAUTHORIZED');
}
