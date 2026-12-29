/**
 * Waits for `work`, but no longer than `ms`. For mail and push behind an
 * answer someone is waiting for: slow work goes on in the background, and a
 * failure after that is reported to `late`.
 */
export async function atMost(ms: number, work: Promise<unknown>, late: (error: Error) => void = () => undefined): Promise<void> {
  let timer: NodeJS.Timeout;
  let over = false;
  const guarded = work.then(
    () => undefined,
    (error) => {
      if (!over) throw error;
      late(error);
    },
  );
  const end = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      over = true;
      resolve();
    }, ms);
  });
  try {
    await Promise.race([guarded, end]);
  } finally {
    clearTimeout(timer);
  }
}
