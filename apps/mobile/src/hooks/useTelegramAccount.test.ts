// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { TelegramAccount } from "../services/telegram";

const { getAccount } = vi.hoisted(() => ({ getAccount: vi.fn() }));
vi.mock("../services/telegram", () => ({ getTelegramAccount: getAccount }));

import { useTelegramAccount } from "./useTelegramAccount";

const accountA: TelegramAccount = { linked: true, phone: "+880111111111", username: "a" };
const accountB: TelegramAccount = { linked: false, phone: null, username: null };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

beforeEach(() => {
  getAccount.mockReset();
});
afterEach(cleanup);

describe("useTelegramAccount", () => {
  it("does not expose one account's answer during or after an account change", async () => {
    const first = deferred<TelegramAccount>();
    const second = deferred<TelegramAccount>();
    getAccount.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useTelegramAccount(id),
      { initialProps: { id: "u1" } },
    );
    expect(result.current.state).toEqual({ status: "loading" });

    // u1 is still in flight when the surface switches to u2.
    rerender({ id: "u2" });
    expect(result.current.state).toEqual({ status: "loading" });

    await act(async () => {
      second.resolve(accountB);
      await second.promise;
    });
    expect(result.current.state).toEqual({ status: "ready", account: accountB });

    // The old account's answer arrives late and must be ignored.
    await act(async () => {
      first.resolve(accountA);
      await first.promise;
    });
    expect(result.current.state).toEqual({ status: "ready", account: accountB });
  });

  it("does not show the previous account's ready answer on the next render", async () => {
    getAccount.mockResolvedValueOnce(accountA).mockReturnValueOnce(new Promise(() => {}));
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useTelegramAccount(id),
      { initialProps: { id: "u1" } },
    );
    await waitFor(() => expect(result.current.state).toEqual({ status: "ready", account: accountA }));

    rerender({ id: "u2" });
    expect(result.current.state).toEqual({ status: "loading" });
  });

  it("keeps the newest focus read when an older read resolves later", async () => {
    const initial = deferred<TelegramAccount>();
    const focused = deferred<TelegramAccount>();
    getAccount.mockReturnValueOnce(initial.promise).mockReturnValueOnce(focused.promise);

    // jsdom's visibility can differ by runner; the focus path is the one under
    // test, so make the capability explicit instead of assuming a default.
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    const { result } = renderHook(() => useTelegramAccount("u1"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(getAccount).toHaveBeenCalledTimes(2);

    await act(async () => {
      focused.resolve(accountB);
      await focused.promise;
    });
    expect(result.current.state).toEqual({ status: "ready", account: accountB });

    await act(async () => {
      initial.resolve(accountA);
      await initial.promise;
    });
    expect(result.current.state).toEqual({ status: "ready", account: accountB });
  });

  it("re-reads on refresh", async () => {
    getAccount.mockResolvedValueOnce(accountA).mockResolvedValueOnce(accountB);
    const { result } = renderHook(() => useTelegramAccount("u1"));
    await waitFor(() => expect(result.current.state).toEqual({ status: "ready", account: accountA }));

    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.state).toEqual({ status: "ready", account: accountB }));
  });
});
