import * as React from "react";

/**
 * Returns `true` only after `active` has stayed true for `delayMs`.
 * Used to show skeletons during long waits and skip them on fast responses
 * (no flash / layout jump, and no timers left running once inactive).
 */
export function useDelayedFlag(active: boolean, delayMs = 600): boolean {
  const [shown, setShown] = React.useState(false);

  React.useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = window.setTimeout(() => setShown(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [active, delayMs]);

  return shown;
}
