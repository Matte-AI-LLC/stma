/** Keep cancellation tied to the actual reader. Some Node 22 fetch responses
 * stop observing their request signal after headers and a garbage collection.
 * A live stream, partial JSON or a provider body must still release its socket. */
export async function* responseChunks(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  let finished = false;
  const cancel = () => {
    if (finished) return;
    finished = true;
    // A pending read settles as soon as the reader closes. A transport's
    // cleanup promise must not delay shutdown or mask the original error.
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) { finished = true; return; }
      yield chunk.value;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
