import { fail } from './errors.js';

// Internal shared consent seam: an absolute deadline also covers time spent queued.
export function confirmationDeadline({ timeoutMs = 30000, deadline } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
      (deadline !== undefined && (!Number.isSafeInteger(deadline) || deadline < 0)))
    throw fail('CONFIG', 'Invalid confirmation timeout or deadline');
  return Math.min(Date.now() + timeoutMs, deadline ?? Number.MAX_SAFE_INTEGER);
}
export function checkConfirmation({ signal, deadline }) {
  if (signal?.aborted) throw fail('CANCELLED', 'Operation cancelled');
  if (Date.now() >= deadline) throw fail('TIMEOUT', 'Operation timed out');
}
export function boundedConfirmation(action, options = {}) {
  let deadline;
  try { deadline = confirmationDeadline(options); }
  catch (error) { return Promise.reject(error); }
  const { signal } = options;
  const scope = new AbortController();
  return new Promise((resolve, reject) => {
    let timer, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      // An event-loop-delayed resolution may beat its timer; clock is authoritative.
      if (!error) {
        try { checkConfirmation({ signal, deadline }); } catch (expired) { error = expired; }
      }
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) { scope.abort(error); reject(error); } else resolve(value);
    };
    const abort = () => finish(fail('CANCELLED', 'Operation cancelled'));
    try { checkConfirmation({ signal, deadline }); }
    catch (error) { finish(error); return; }
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => finish(fail('TIMEOUT', 'Operation timed out')), Math.max(1, deadline - Date.now()));
    Promise.resolve().then(() => {
      // Do not even invoke a stale queued prompt.
      if (settled) return;
      checkConfirmation({ signal, deadline });
      return action(scope.signal, deadline);
    }).then(value => finish(undefined, value),
      () => {
        try { checkConfirmation({ signal, deadline }); }
        catch (expired) { finish(expired); return; }
        finish(fail('GATE_FAILED', 'Human confirmation callback failed'));
      });
  });
}
