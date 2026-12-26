import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../../errors.js';
import { provisionActor } from '../auth/actors.js';
import { inaccessibleHash, signToken, validate } from '../auth/credentials.js';

export function batchSchema(env) {
  return z.strictObject({
    riders: z.int().min(0).max(env.EVAL_MAX_RIDERS),
    restaurants: z.int().min(0).max(env.EVAL_MAX_RESTAURANTS),
    customers: z.int().min(0).max(env.EVAL_MAX_CUSTOMERS),
    near: z.strictObject({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    }),
    rider_capacity: z.int().positive().max(env.EVAL_MAX_RIDER_CAPACITY),
  }).refine(b => b.riders + b.restaurants + b.customers <= env.EVAL_MAX_TOTAL);
}

function actorInput(role, batch) {
  const id = randomUUID();
  const actor = { role, name: 'Eval ' + id, email: id + '@eval.invalid' };
  if (role === 'RIDER') actor.capacity = batch.rider_capacity;
  if (role === 'RESTAURANT') {
    const offset = () => (Math.random() - 0.5) * 0.01;
    actor.restaurantName = 'Restaurant ' + id;
    actor.latitude = Math.min(90, Math.max(-90, batch.near.lat + offset()));
    actor.longitude = ((batch.near.lng + offset() + 540) % 360) - 180;
  }
  return actor;
}

const groups = [['riders', 'RIDER'], ['restaurants', 'RESTAURANT'], ['customers', 'CUSTOMER']];

async function provisionBatch(pool, env, batch) {
  const result = { riders: [], restaurants: [], customers: [] };
  if (!batch.riders && !batch.restaurants && !batch.customers) return result;

  // Pay the one-time bcrypt cost before occupying a PostgreSQL connection.
  await inaccessibleHash(env);
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const options = { client, tokenOnly: true, savepoint: false };
    for (const [key, role] of groups) {
      for (let i = 0; i < batch[key]; i++) {
        const user = await provisionActor(pool, env, actorInput(role, batch), options);
        const entry = { id: user.profile_id, token: signToken(user, env) };
        if (role === 'RIDER') entry.capacity = batch.rider_capacity;
        result[key].push(entry);
      }
    }
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export function evaluationEndpoint(pool, env) {
  const schema = batchSchema(env);
  let active = 0;
  const waiting = [];
  return async (req, res) => {
    const batch = validate(schema, req.body);
    if (active >= 2) {
      if (waiting.length >= 8) throw new HttpError(503, 'EVAL_BUSY');
      await new Promise(resolve => waiting.push(resolve));
    } else {
      active++;
    }
    try {
      if (!res.destroyed) res.json(await provisionBatch(pool, env, batch));
    } finally {
      // Hand this slot directly to the next waiter.
      if (waiting.length) waiting.shift()();
      else active--;
    }
  };
}
