-- The caller selects a bounded batch. Recheck under Redis serialization before removal.
if #ARGV < 2 or #ARGV > 1001 or #KEYS ~= #ARGV + 1 or not tonumber(ARGV[1]) then
  return redis.error_reply('invalid cleanup batch')
end
for i = 1, 2 do
  local kind = redis.call('TYPE', KEYS[i]).ok
  if kind ~= 'none' and kind ~= 'zset' then return redis.error_reply('invalid location index') end
end
local cutoff = tonumber(ARGV[1])
local removed = 0
for i = 2, #ARGV do
  local score = tonumber(redis.call('ZSCORE', KEYS[2], ARGV[i]))
  if score and score <= cutoff then
    redis.call('ZREM', KEYS[1], ARGV[i])
    redis.call('ZREM', KEYS[2], ARGV[i])
    redis.call('DEL', KEYS[i+1])
    removed = removed + 1
  end
end
return removed
