import { z } from 'zod';
import { HttpError } from '../../errors.js';
import { email, name, hashPassword, inaccessibleHash, validate } from './credentials.js';

const base = { email, name, password: z.string().optional() };
const actorSchema = z.discriminatedUnion('role', [
  z.strictObject({ ...base, role: z.literal('CUSTOMER') }),
  z.strictObject({ ...base, role: z.literal('ADMIN') }),
  z.strictObject({ ...base, role: z.literal('RIDER'), capacity: z.int32().positive().default(2) }),
  z.strictObject({ ...base, role: z.literal('RESTAURANT'), restaurantName: name,
    latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }),
]);

async function insertActor(client, actor, hash) {
  const { rows: [user] } = await client.query(
    `INSERT INTO users (name,email,password_hash,role) VALUES ($1,$2,$3,$4)
     ON CONFLICT (email) DO NOTHING RETURNING id,name,email,role`,
    [actor.name, actor.email, hash, actor.role]);
  if (!user) throw new HttpError(409, 'EMAIL_IN_USE');

  let profile;
  switch (actor.role) {
    case 'CUSTOMER':
      profile = await client.query('INSERT INTO customers (user_id) VALUES ($1) RETURNING id', [user.id]);
      break;
    case 'RESTAURANT':
      profile = await client.query(
        'INSERT INTO restaurants (user_id,name,latitude,longitude) VALUES ($1,$2,$3,$4) RETURNING id',
        [user.id, actor.restaurantName, actor.latitude, actor.longitude]);
      break;
    case 'RIDER':
      profile = await client.query('INSERT INTO riders (user_id,capacity) VALUES ($1,$2) RETURNING id',
        [user.id, actor.capacity]);
      break;
  }
  return { ...user, profile_id: profile?.rows[0].id ?? null };
}

// A supplied client must already be inside a caller-owned transaction.
export async function provisionActor(pool, env, input, {
  client, tokenOnly = false, savepoint = true,
} = {}) {
  const actor = validate(actorSchema, input);
  if (tokenOnly !== (actor.password === undefined)) throw new HttpError(400, 'INVALID_REQUEST');
  const hash = tokenOnly ? await inaccessibleHash(env) : await hashPassword(actor.password, env);
  // Atomic batches abort the entire outer transaction on the first failure.
  if (client && !savepoint) return insertActor(client, actor, hash);
  const db = client ?? await pool.connect();
  try {
    await db.query(client ? 'SAVEPOINT provision_actor' : 'BEGIN');
    try {
      const user = await insertActor(db, actor, hash);
      await db.query(client ? 'RELEASE SAVEPOINT provision_actor' : 'COMMIT');
      return user;
    } catch (error) {
      await db.query(client ? 'ROLLBACK TO SAVEPOINT provision_actor' : 'ROLLBACK');
      if (client) await db.query('RELEASE SAVEPOINT provision_actor');
      throw error;
    }
  } finally {
    if (!client) db.release();
  }
}

const lookup = `SELECT u.id,u.name,u.email,u.role,
    c.id AS customer, r.id AS restaurant, d.id AS rider,
    r.name AS restaurant_name,r.latitude,r.longitude,d.capacity,d.active_load,d.is_available`;
const joins = ` FROM users u LEFT JOIN customers c ON c.user_id=u.id
    LEFT JOIN restaurants r ON r.user_id=u.id LEFT JOIN riders d ON d.user_id=u.id`;

export async function findActor(db, { id, email }) {
  const result = id
    ? await db.query(lookup + joins + ' WHERE u.id=$1', [id])
    : await db.query(lookup + ',u.password_hash' + joins + ' WHERE u.email=$1', [email]);
  const row = result.rows[0];
  if (!row) return null;
  const { customer, restaurant, rider, name, role, capacity, active_load, is_available } = row;
  const profileId = { CUSTOMER: customer, RESTAURANT: restaurant, RIDER: rider, ADMIN: null }[role];
  if ([customer, restaurant, rider].filter(Boolean).length !== (role === 'ADMIN' ? 0 : 1)
      || (role !== 'ADMIN' && !profileId)) return null;

  const user = { id: row.id, name, email: row.email, role, profile_id: profileId };
  let profile = profileId ? { id: profileId } : null;
  if (restaurant) Object.assign(profile, {
    name: row.restaurant_name, latitude: row.latitude, longitude: row.longitude,
  });
  if (rider) Object.assign(profile, { capacity, active_load, is_available });
  return { user, profile, hash: row.password_hash };
}
