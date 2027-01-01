// Background callbacks belong to the client that scheduled them.
const timeouts = new WeakMap();

export function scheduleTask(client, run, ms) {
  if (client.stopping) return;
  const timers = timeouts.get(client) ?? new Set();
  timeouts.set(client, timers);
  const timer = setTimeout(() => {
    timers.delete(timer);
    if (!client.stopping) return run();
  }, ms);
  timers.add(timer);
  timer.unref?.();
}

export function stopTaskTimers(client) {
  for (const timer of timeouts.get(client) ?? []) clearTimeout(timer);
  timeouts.delete(client);
}
