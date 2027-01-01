// Background callbacks belong to the client that scheduled them.
const timeouts = new WeakMap();
const intervals = new WeakMap();

// Cancelling a timer or listener does not stop an already running callback.
export async function trackTask(client, pending) {
  client.activeJobs?.add(pending);
  try {
    return await pending;
  } finally {
    client.activeJobs?.delete(pending);
  }
}

export function scheduleTask(client, run, ms) {
  if (client.stopping) return;
  const timers = timeouts.get(client) ?? new Set();
  timeouts.set(client, timers);
  const timer = setTimeout(() => {
    timers.delete(timer);
    if (!client.stopping) return trackTask(client, run());
  }, ms);
  timers.add(timer);
  timer.unref?.();
}

export function scheduleInterval(client, run, ms) {
  if (!client || client.stopping) return null;
  const timers = intervals.get(client) ?? new Set();
  intervals.set(client, timers);
  const timer = setInterval(() => {
    if (client.stopping) {
      clearInterval(timer);
      timers.delete(timer);
      return;
    }
    const result = run();
    if (result && typeof result.then === 'function') {
      void trackTask(client, result).catch(() => {});
    }
  }, ms);
  timers.add(timer);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    timers.delete(timer);
  };
}

export function stopTaskTimers(client) {
  for (const timer of timeouts.get(client) ?? []) clearTimeout(timer);
  timeouts.delete(client);
  for (const timer of intervals.get(client) ?? []) clearInterval(timer);
  intervals.delete(client);
}
