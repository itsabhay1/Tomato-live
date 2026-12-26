export function startCleanup(locations, env, logger) {
  let timer;
  let stopped = false;
  let running;
  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      running = locations.cleanupStale()
        .catch(() => logger.warn('Rider cleanup failed'))
        .finally(schedule);
    }, env.RIDER_STALE_CLEANUP_INTERVAL_MS);
    timer.unref();
  }
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
