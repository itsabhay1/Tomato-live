import { companionSQL } from '../dispatch/routes-plan.js';
import { z } from 'zod';
import { HttpError } from '../../errors.js';
import { authenticate, assertOrderAccess } from '../auth/access.js';
import { validate } from '../auth/credentials.js';
import { estimate } from './eta.js';
import { notifications } from './subscriber.js';

const terminal = status => status === 'DELIVERED' || status === 'CANCELLED';
const orderId = z.uuid().toLowerCase();

function snapshot(order, location, env, now) {
  const online = Boolean(location?.online && !terminal(order.status) &&
    now - location.last_seen_ms < env.RIDER_OFFLINE_TIMEOUT_SECONDS * 1000);
  const timestamp = Math.max(order.updated_at.getTime(), online ? location.last_seen_ms : 0);
  return {
    version: 1, order_id: order.id, status: order.status, payment_status: order.payment_status,
    assigned_rider_id: order.assigned_rider_id,
    rider_online: order.assigned_rider_id && !terminal(order.status) ? online : null,
    rider_location: online ? { lat: location.lat, lng: location.lng,
      updated_at: new Date(location.last_seen_ms).toISOString() } : null,
    ...estimate(order, online ? location : null, env, now),
    updated_at: new Date(timestamp).toISOString(),
  };
}

function eventName(previous, data) {
  if (!previous) return 'tracking_snapshot';
  if (terminal(data.status)) return 'tracking_complete';
  if (previous.assigned_rider_id !== data.assigned_rider_id) return 'rider_assigned';
  if (previous.status !== data.status || previous.payment_status !== data.payment_status) return 'order_status';
  if (previous.rider_online !== data.rider_online) return data.rider_online ? 'rider_online' : 'rider_offline';
  if (JSON.stringify(previous.rider_location) !== JSON.stringify(data.rider_location)) return 'rider_location';
  // Companion changes can alter remaining travel without a GPS or lifecycle change.
  // Compare duration only, since absolute arrival also moves with the observation clock.
  if (previous.eta_seconds !== data.eta_seconds) return 'tracking_snapshot';
}

// Revalidate ownership and identity in one statement per batch, including role revocation.
// Pass only distinct (order,user) pairs even when many tabs share one order.
async function load(pool, pairs) {
  const { rows } = await pool.query(
    `SELECT ${companionSQL},o.id,o.status,o.payment_status,o.assigned_rider_id,o.delivered_at,o.updated_at,
       o.delivery_latitude,o.delivery_longitude,s.latitude,s.longitude,u.id AS uid,u.role,
       c.id AS customer,r.id AS restaurant,d.id AS rider
     FROM unnest($1::uuid[],$2::uuid[]) AS watch(oid,uid)
     JOIN orders o ON o.id=watch.oid JOIN restaurants s ON s.id=o.restaurant_id
     JOIN users u ON u.id=watch.uid
     LEFT JOIN customers c ON c.user_id=u.id LEFT JOIN restaurants r ON r.user_id=u.id
     LEFT JOIN riders d ON d.user_id=u.id
     WHERE (u.role='ADMIN' OR (u.role='CUSTOMER' AND c.id=o.customer_id)
       OR (u.role='RESTAURANT' AND r.id=o.restaurant_id)
       OR (u.role='RIDER' AND d.id=o.assigned_rider_id))`,
    [pairs.map(p=>p.id),pairs.map(p=>p.auth.userId)]);
  return new Map(rows.map(row=>[row.id + row.uid,row]));
}

export function createTracking(deps) {
  const { env, logger, pool, locations } = deps;
  const orders = new Map(), riders = new Map(), users = new Map(), dirty = new Set();
  let active = 0, timer, running, closed = false, nextCheck = 0;
  const metrics = { events: 0, backpressure: 0, batches: 0 };
  const notify = notifications(deps, mark, id => riders.get(id)?.forEach(mark), refreshAll);

  function index(entry, rider) {
    if (entry.rider === rider) return;
    const previous = riders.get(entry.rider);
    previous?.delete(entry.id);
    if (!previous?.size) riders.delete(entry.rider);
    entry.rider = rider;
    if (rider) {
      if (!riders.has(rider)) riders.set(rider,new Set());
      riders.get(rider).add(entry.id);
    }
  }

  function remove(client, error) {
    const {entry,auth,res,req,cleanup} = client;
    if (!entry.clients.delete(client)) return;
    req.off('aborted',cleanup);
    res.off('close',cleanup);
    res.off('error',cleanup);
    if (!entry.clients.size) {
      index(entry,null);
      orders.delete(entry.id);
      dirty.delete(entry);
    }
    const count = users.get(auth.userId)-1;
    if (count) users.set(auth.userId,count);
    else users.delete(auth.userId);
    if (--active === 0) {
      clearInterval(timer);
      timer = undefined;
      notify.stop();
    }
    if (res.destroyed) return;
    if (!res.headersSent && error) client.next(error);
    else res.end();
  }

  // Never queue another frame for a socket above its writable high-water mark.
  function write(client, frame) {
    if (Date.now() >= client.expiry) return remove(client,new HttpError(401,'UNAUTHORIZED'));
    if (client.res.destroyed) return remove(client);
    if (!client.res.write(frame)) {
      metrics.backpressure++;
      client.res.destroy();
      remove(client);
      return false;
    }
    return true;
  }

  function deliver(client, data) {
    if (Date.now() >= client.expiry) return remove(client,new HttpError(401,'UNAUTHORIZED'));
    const type = eventName(client.last,data);
    if (!type) return;
    const {res} = client;
    if (!res.headersSent) {
      res.set({'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform',
        'X-Accel-Buffering':'no',Connection:'keep-alive'});
      res.flushHeaders();
    }
    if (write(client,'event: '+type+'\ndata: '+JSON.stringify(data)+'\n\n')) {
      client.last = data;
      metrics.events++;
      if (terminal(data.status)) remove(client);
    }
  }

  async function update(entries) {
    const clients = entries.flatMap(e=>[...e.clients]);
    const pairs = new Map(clients.map(c=>[c.key,c]));
    metrics.batches++;
    const rows = await load(pool,[...pairs.values()]);
    const ids = new Set();
    for (const c of clients) {
      if (!c.entry.clients.has(c)) continue;
      const row = rows.get(c.key);
      if (!row || row.role !== c.auth.role ||
          (row[row.role.toLowerCase()] ?? null) !== c.auth.profileId ||
          [row.customer,row.restaurant,row.rider].filter(Boolean).length !== (row.role==='ADMIN'?0:1)) {
        remove(c,new HttpError(404,'NOT_FOUND'));
        continue;
      }
      const id = terminal(row.status) ? null : row.assigned_rider_id;
      index(c.entry,id);
      if (id) ids.add(id);
    }
    // Pub/Sub messages are hints only. Redis metadata + heartbeat is the current snapshot,
    // so a late notification cannot overwrite a newer location.
    const keys = [...ids];
    const points = keys.length ? await locations.readLocations(keys) : [];
    const byRider = new Map(keys.map((key,i)=>[key,points[i]]));
    const cache = new Map();
    for (const c of clients) {
      if (!c.entry.clients.has(c)) continue;
      const row = rows.get(c.key);
      if (!cache.has(c.id)) cache.set(c.id,snapshot(row,byRider.get(c.entry.rider),env,Date.now()));
      deliver(c,cache.get(c.id));
    }
  }

  // One pending bit per tracked order. Hints arriving during a read schedule a follow-up.
  async function drain() {
    while (dirty.size && !closed) {
      const entries = [];
      for (const entry of dirty) {
        dirty.delete(entry);
        entries.push(entry);
        if (entries.length === 100) break;
      }
      try { await update(entries); }
      catch {
        logger.warn('Tracking state unavailable');
        for (const entry of entries) for (const c of entry.clients) {
          remove(c,new HttpError(503,'TRACKING_UNAVAILABLE'));
        }
      }
    }
  }
  function schedule() {
    if (!running && dirty.size) {
      running = new Promise(resolve=>setImmediate(resolve)).then(drain).finally(()=>{
        running = undefined;
        if (!closed) schedule();
      });
    }
  }
  function mark(id) {
    const entry = orders.get(id);
    if (entry && !closed) {
      dirty.add(entry);
      schedule();
    }
  }
  function refreshAll() { for (const id of orders.keys()) mark(id); }

  function tick() {
    const now = Date.now();
    if (now >= nextCheck) {
      nextCheck = now + env.TRACKING_RECONCILE_INTERVAL_MS;
      refreshAll();
    }
    for (const entry of orders.values()) for (const c of entry.clients) {
      if (now >= c.expiry) {
        remove(c,new HttpError(401,'UNAUTHORIZED'));
        continue;
      }
      if (!c.last) continue;
      if (c.last.rider_online && now-Date.parse(c.last.rider_location.updated_at) >=
        env.RIDER_OFFLINE_TIMEOUT_SECONDS*1000) mark(c.id);
      if (now >= c.heartbeat) {
        write(c,': keepalive\n\n');
        c.heartbeat = now + env.TRACKING_HEARTBEAT_INTERVAL_MS;
      }
    }
  }

  async function connect(req,res,next) {
    const id = validate(orderId,req.params.id);
    const auth = req.auth;
    await assertOrderAccess(pool,auth,id,{allowAdmin:true});
    if (closed || !deps.redis?.duplicate) throw new HttpError(503,'TRACKING_UNAVAILABLE');
    if (res.destroyed) return;
    const count = users.get(auth.userId) ?? 0;
    if (active >= env.TRACKING_MAX_CONNECTIONS || count >= env.TRACKING_MAX_CONNECTIONS_PER_USER) {
      throw new HttpError(429,'TRACKING_LIMIT');
    }
    const entry = orders.get(id) ?? { id,clients:new Set() };
    const client = {id,entry,auth,res,req,next,key:id+auth.userId,expiry:res.locals.expiresAt,
      heartbeat:Date.now()+env.TRACKING_HEARTBEAT_INTERVAL_MS};
    client.cleanup = () => remove(client);
    req.once('aborted',client.cleanup);
    res.once('close',client.cleanup);
    res.once('error',client.cleanup);
    entry.clients.add(client);
    orders.set(id,entry);
    users.set(auth.userId,count+1);
    if (++active === 1) {
      notify.start();
      nextCheck = Date.now()+env.TRACKING_RECONCILE_INTERVAL_MS;
      timer = setInterval(tick,250);
      timer.unref();
    }
    mark(id);
  }

  return {
    route:[authenticate(pool,env),connect],
    changed:notify.changed,
    get subscriber() { return notify.connection; },
    stats:()=>({...metrics,active,orders:orders.size,riders:riders.size,users:users.size,timer:Boolean(timer)}),
    async close() {
      closed = true;
      for (const entry of orders.values()) for (const c of entry.clients) {
        remove(c,new HttpError(503,'TRACKING_UNAVAILABLE'));
      }
      await running;
    },
  };
}
