/**
 * Single-flight gate for form submits. React state (`submitting`) only updates on
 * the next render, so two clicks in the same tick would both pass a state check.
 * The gate flips synchronously, so only the first call runs until it settles.
 */
export function createSubmitGate() {
  let busy = false;
  return {
    get busy() {
      return busy;
    },
    async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
      if (busy) return undefined;
      busy = true;
      try {
        return await fn();
      } finally {
        busy = false;
      }
    },
  };
}
