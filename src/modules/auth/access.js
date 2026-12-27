import { z } from 'zod';
import { HttpError } from '../../errors.js';
import { verifyToken } from './credentials.js';
import { findActor } from './actors.js';

export function authenticate(pool, env) {
  return async (req, res, next) => {
    const match = /^Bearer +([^\s]+)$/i.exec(req.get('authorization') ?? '');
    if (!match) throw new HttpError(401, 'UNAUTHORIZED');
    const token = verifyToken(match[1], env);
    const actor = await findActor(pool, { id: token.sub });
    if (!actor || actor.user.role !== token.role || actor.user.profile_id !== token.profile_id) {
      throw new HttpError(401, 'UNAUTHORIZED');
    }
    const { user, profile } = actor;
    req.auth = Object.freeze({ userId: user.id, role: user.role, profileId: user.profile_id });
    res.locals.identity = { user, profile };
    res.locals.expiresAt = token.exp * 1000;
    next();
  };
}

export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.auth) throw new HttpError(401, 'UNAUTHORIZED');
    if (!allowedRoles.includes(req.auth.role)) throw new HttpError(403, 'FORBIDDEN');
    next();
  };
}

const orderQueries = {
  CUSTOMER: 'SELECT * FROM orders WHERE id=$1 AND customer_id=$2',
  RESTAURANT: 'SELECT * FROM orders WHERE id=$1 AND restaurant_id=$2',
  RIDER: 'SELECT * FROM orders WHERE id=$1 AND assigned_rider_id=$2',
  ADMIN: 'SELECT * FROM orders WHERE id=$1',
};
const offerQueries = {
  RIDER: 'SELECT id FROM dispatch_offers WHERE id=$1 AND rider_id=$2',
  ADMIN: 'SELECT id FROM dispatch_offers WHERE id=$1',
};

function ownership(queries) {
  return async (db, auth, id, { allowAdmin = false, forUpdate = false } = {}) => {
    if (!auth) throw new HttpError(401, 'UNAUTHORIZED');
    const admin = auth.role === 'ADMIN';
    if (!Object.hasOwn(queries, auth.role) || (admin && !allowAdmin)) {
      throw new HttpError(403, 'FORBIDDEN');
    }
    if (!z.uuid().safeParse(id).success) throw new HttpError(404, 'NOT_FOUND');
    // A locked read rechecks the ownership predicate after a concurrent writer commits.
    const sql = queries[auth.role] + (forUpdate ? ' FOR UPDATE' : '');
    const result = await db.query(sql, admin ? [id] : [id, auth.profileId]);
    if (!result.rowCount) throw new HttpError(404, 'NOT_FOUND');
    return result.rows[0];
  };
}

export const assertOrderAccess = ownership(orderQueries);
export const assertOfferAccess = ownership(offerQueries);
