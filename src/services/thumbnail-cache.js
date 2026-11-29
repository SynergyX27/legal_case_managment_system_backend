// Small process-local cache. Authorization must run before every access, including 304 responses.
export function createThumbnailCache({
  maxBytes = 32 * 1024 * 1024,
  ttl = 5 * 60000,
  maxActive = 4,
} = {}) {
  const entries = new Map(),
    pending = new Map(),
    waiting = [];
  let bytes = 0,
    active = 0;
  async function slot(fn) {
    if (active >= maxActive) {
      if (waiting.length >= 100) throw new Error("Thumbnail queue busy");
      await new Promise((resolve) => waiting.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  }
  return async function get(key, load) {
    const old = entries.get(key);
    if (old && old.expires > Date.now()) {
      entries.delete(key);
      entries.set(key, old);
      return old.value;
    }
    if (old) {
      entries.delete(key);
      bytes -= old.size;
    }
    if (pending.has(key)) return pending.get(key);
    const task = slot(async () => {
      const value = await load(),
        size = value?.length || 0;
      if (size <= maxBytes) {
        while (
          entries.size &&
          (bytes + size > maxBytes || entries.size >= 1000)
        ) {
          const first = entries.keys().next().value;
          bytes -= entries.get(first).size;
          entries.delete(first);
        }
        entries.set(key, {
          value,
          size,
          expires: Date.now() + (value ? ttl : 30000),
        });
        bytes += size;
      }
      return value;
    });
    pending.set(key, task);
    try {
      return await task;
    } finally {
      pending.delete(key);
    }
  };
}
