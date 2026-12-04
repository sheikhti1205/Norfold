import { useCallback, useEffect, useRef, useState } from "react";
import { getTelegramAccount, type TelegramAccount } from "../services/telegram";

/**
 * The one account-state reader for Telegram verification.
 *
 * `telegram_links` is the only proof of a verified mobile number (Norfold has
 * no SMS lane), so every surface that asks "is this account's number verified"
 * reads this RPC instead of `users.phone_verified`, which tracks the retired
 * typed-number path. The read repeats when the app regains focus: the common
 * route is out to the bot, tap Share my number, then back to the page, and a
 * stale "Not verified" after a real verification is the defect this fixes.
 *
 * `refresh` lets a surface that just finished linking or unlinking re-read
 * immediately instead of waiting for the next focus event.
 */
export type TelegramAccountState =
  | { status: "loading" }
  | { status: "unavailable" }
  | { status: "ready"; account: TelegramAccount };

export interface TelegramAccountReader {
  state: TelegramAccountState;
  refresh: () => void;
}

export function useTelegramAccount(userId: string | undefined): TelegramAccountReader {
  const [state, setState] = useState<TelegramAccountState>({ status: "loading" });
  // The account `state` describes. A change of account must not expose the
  // previous account's answer for even one paint, so the answer is only used
  // while it belongs to the current id (the `scoped` pattern Profile uses).
  const [stateFor, setStateFor] = useState<string | undefined>(userId);
  const [revision, setRevision] = useState(0);
  // Newest-wins guard: focus/visibility can start overlapping reads, and a
  // slower earlier answer must never overwrite a newer one.
  const latestRequest = useRef(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    let alive = true;
    const scope = userId;
    const load = () => {
      const request = ++latestRequest.current;
      void getTelegramAccount().then(
        (account) => {
          if (!alive || request !== latestRequest.current) return;
          setState({ status: "ready", account });
          setStateFor(scope);
        },
        () => {
          if (!alive || request !== latestRequest.current) return;
          setState({ status: "unavailable" });
          setStateFor(scope);
        },
      );
    };

    if (!userId) {
      setState({ status: "loading" });
      setStateFor(undefined);
      return () => {
        alive = false;
        latestRequest.current += 1;
      };
    }

    setState({ status: "loading" });
    setStateFor(scope);
    load();
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      alive = false;
      // Invalidate every read started by this account's lifetime, including
      // one still in flight when the account changed or the surface unmounted.
      latestRequest.current += 1;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [userId, revision]);

  const scopedState = stateFor === userId ? state : { status: "loading" as const };
  return { state: scopedState, refresh };
}
