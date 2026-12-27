import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../../errors.js';
import { transaction } from '../../db/transaction.js';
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

// Only fixed role-specific SQL is interpolated. The generated UUID joins each
// returned user to its profile without relying on INSERT result ordering.
const profiles = {
  CUSTOMER: 'INSERT INTO customers (user_id) SELECT id FROM inserted',
  RIDER: 'INSERT INTO riders (user_id,capacity) SELECT id,capacity FROM inserted JOIN input USING(id)',
  RESTAURANT: `INSERT INTO restaurants (user_id,name,latitude,longitude)
    SELECT id,"restaurantName",latitude,longitude FROM inserted JOIN input USING(id)`,
};

async function provisionBatch(pool, env, batch) {
  const result = { riders: [], restaurants: [], customers: [] };
  if (!batch.riders && !batch.restaurants && !batch.customers) return result;
  const hash = await inaccessibleHash(env);
  return transaction(pool, async client => {
    for (const [key, role] of groups) {
      for (let i=0; i<batch[key]; i+=250) {
        const records = Array.from({ length: Math.min(250,batch[key]-i) },
          () => ({ ...actorInput(role,batch), id:randomUUID() }));
        const { rows } = await client.query(
          `WITH input AS (
             SELECT * FROM jsonb_to_recordset($1::jsonb) AS a(id uuid,name text,email text,
               capacity int,"restaurantName" text,latitude float8,longitude float8)
           ), inserted AS (
             INSERT INTO users (id,name,email,password_hash,role)
             SELECT id,name,email,$2,$3 FROM input RETURNING id
           )
           ${profiles[role]} RETURNING user_id AS id,id AS profile_id`,
          [JSON.stringify(records),hash,role]);
        if (rows.length !== records.length) throw new Error('Incomplete evaluation batch');
        for (const user of rows) {
          const entry = { id:user.profile_id, token:signToken({ ...user,role },env) };
          if (role==='RIDER') entry.capacity=batch.rider_capacity;
          result[key].push(entry);
        }
      }
    }
    return result;
  });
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
