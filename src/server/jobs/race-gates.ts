import type { BatchRepository } from "../ports";

/**
 * TEST HELPER (D-134), not used by the application: forces the interleaving behind the M6 race on any repository.
 * The second claim of a run queries (and finds nothing), then the first step finishes and commits its next step,
 * then the second claim returns. Wraps `claimStep` and `completeStep` of the given repository object only.
 */
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
};

/**
 * Forces the interleaving: the second claim queries (and finds nothing), then A finishes and commits B, then the second
 * claim returns. `repo` is any repository (local or PostgreSQL).
 */
export function forceRace(repo: BatchRepository) {
  const queried = gate(); // the in-flight claim has looked
  const committed = gate(); // A's completion (with B) is committed
  let claims = 0;
  const claimStep = repo.claimStep.bind(repo);
  repo.claimStep = async (...args: Parameters<BatchRepository["claimStep"]>) => {
    const n = ++claims;
    const result = await claimStep(...args);
    if (n === 2) {
      queried.open();
      await committed.opened;
      await new Promise((r) => setTimeout(r, 10)); // A's own bookkeeping (leaving the running set) is done
    }
    return result;
  };
  const completeStep = repo.completeStep.bind(repo);
  let completions = 0;
  repo.completeStep = async (...args: Parameters<BatchRepository["completeStep"]>) => {
    const ok = await completeStep(...args);
    if (++completions === 1) committed.open();
    return ok;
  };
  return { queried: queried.opened };
}

