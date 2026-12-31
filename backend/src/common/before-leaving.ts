import { atMost } from './at-most';

/** What nobody waits for but must still get out, as nobody says it again after a deploy. */
const pending = new Set<Promise<unknown>>();

export function beforeLeaving<T>(work: Promise<T>): Promise<T> {
  pending.add(work);
  const done = () => void pending.delete(work);
  work.then(done, done);
  return work;
}

/** Also waits for what is added meanwhile, but not forever: ECS kills after 30 s. */
export function allTold(ms: number): Promise<void> {
  return atMost(ms, (async () => {
    while (pending.size) await Promise.allSettled(pending);
  })());
}
