// Background callbacks belong to the client that scheduled them.
const timeouts = new WeakMap();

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

export function stopTaskTimers(client) {
  for (const timer of timeouts.get(client) ?? []) clearTimeout(timer);
  timeouts.delete(client);
}
