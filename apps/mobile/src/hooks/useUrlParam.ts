import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import { useFrozenLocation } from "../components/PostNavigation";

/**
 * useState persisted to a URL search param.
 *
 * The initial value is seeded from the URL on mount, allowing deep-links and
 * copied links to restore the filter. Later URL changes are not read back.
 * Edits replace the current history entry so typing does not spam history.
 * An empty value removes the param to keep links clean.
 *
 * A page rendered at a frozen background location (a report open over it) does
 * not write at all: its `useLocation` is the background, so a write resolves
 * there and would replace the report's address. The value still changes in
 * memory; it is just not published while the report is the live route.
 */
export function useUrlParam(key: string, initial = ""): [string, (value: string) => void] {
  const [params, setParams] = useSearchParams();
  const frozen = useFrozenLocation();
  const [value, setValue] = useState(() => params.get(key) ?? initial);

  useEffect(() => {
    if (frozen) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if ((next.get(key) ?? "") === value) return prev;
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  }, [frozen, key, value, setParams]);

  return [value, setValue];
}
