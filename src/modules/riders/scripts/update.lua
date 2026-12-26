-- Validate all key types and inputs before the first write. Lua errors do not undo writes.
local function compatible(key, expected)
  local kind = redis.call('TYPE', key).ok
  return kind == 'none' or kind == expected
end
if not compatible(KEYS[1], 'zset') or not compatible(KEYS[2], 'zset')
   or not compatible(KEYS[3], 'string') then
  return redis.error_reply('location key type mismatch')
end

local event = cjson.decode(ARGV[1])
local ttl = tonumber(ARGV[4])
local id = event.rider_id
local ts = event.timestamp
if type(id) ~= 'string' or #id ~= 36 or not id:match('^[a-f0-9%-]+$')
   or event.type ~= 'RIDER_LOCATION_UPDATED'
   or type(ts) ~= 'number' or ts < 0 or ts > 9007199254740991 or ts ~= math.floor(ts)
   or type(event.sequence) ~= 'number' or event.sequence < 0 or event.sequence ~= math.floor(event.sequence)
   or type(event.lat) ~= 'number' or math.abs(event.lat) > 85.05112878
   or type(event.lng) ~= 'number' or math.abs(event.lng) > 180
   or tonumber(ARGV[2]) ~= event.lng or tonumber(ARGV[3]) ~= event.lat
   or not ttl or ttl < 1 or ttl > 86400 or ttl ~= math.floor(ttl) then
  return redis.error_reply('invalid location')
end

local seen = tonumber(redis.call('ZSCORE', KEYS[2], id))
if seen and seen > ts then return 0 end
if seen and seen == ts then
  local previous = redis.call('GET', KEYS[3])
  if previous and cjson.decode(previous).sequence >= event.sequence then return 0 end
end

-- Use the original decimal strings so Lua's number conversion cannot round coordinates.
redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[3], id)
redis.call('ZADD', KEYS[2], ts, id)
redis.call('SET', KEYS[3], ARGV[1], 'EX', ttl)
redis.pcall('PUBLISH', ARGV[5], ARGV[1])
return 1
