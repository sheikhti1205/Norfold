// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicUser } from "@norfold/shared";
import {
  __resetGoogleSignInSeams,
  __setGoogleSignInSeams,
  GoogleSignInButton,
  type GoogleSignInOutcome,
} from "./GoogleSignInButton";

const FAKE_USER: PublicUser = {
  id: "u1",
  username: "test_user",
  email: "test@example.com",
  phone: "+8801812345678",
  emailVerified: true,
  phoneVerified: false,
  avatarUrl: null,
  createdAt: "2026-01-01T00:00:00Z",
};

afterEach(() => {
  cleanup();
  __resetGoogleSignInSeams();
  vi.restoreAllMocks();
});

function configureAvailable(seams?: {
  start?: (opts: { mode: "signin" | "signup" }) => Promise<{
    idToken: string;
    nonce: string;
    email?: string | null;
    name?: string | null;
    avatarUrl?: string | null;
    phone?: string | null;
  }>;
  signIn?: (idToken: string, nonce: string) => Promise<GoogleSignInOutcome>;
  fallback?: () => Promise<void>;
  closeBrowser?: () => Promise<void>;
  onBrowserFinished?: (callback: () => void) => Promise<() => void>;
}) {
  __setGoogleSignInSeams({
    strategy: () => "android-native",
    startGoogleSignIn:
      seams?.start ??
      (async () => {
        throw new Error("startGoogleSignIn must not be called");
      }),
    signInWithGoogleIdToken:
      seams?.signIn ??
      (async () => {
        throw new Error("signInWithGoogleIdToken must not be called");
      }),
    startBrowserFallback:
      seams?.fallback ??
      (async () => {
        throw Object.assign(new Error("no browser fallback in this test"), { kind: "try_again" });
      }),
    closeBrowser: seams?.closeBrowser ?? (async () => {}),
    onBrowserFinished: seams?.onBrowserFinished ?? (async () => () => {}),
  });
}

describe("GoogleSignInButton (S3)", () => {
  it("allows retry after the fallback browser is dismissed", async () => {
    let finish!: () => void;
    const remove = vi.fn();
    const fallback = vi.fn(async () => {});
    configureAvailable({
      start: async () => { throw Object.assign(new Error(), { kind: "unavailable" }); },
      fallback,
      onBrowserFinished: async (callback) => { finish = callback; return remove; },
    });
    render(<GoogleSignInButton mode="signin" onDone={() => {}} />);
    const button = screen.getByRole("button", { name: "Continue with Google" });
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("button", { name: "Continue in browser" }));
    await waitFor(() => expect(fallback).toHaveBeenCalledTimes(1));
    expect(button.hasAttribute("disabled")).toBe(true);
    act(() => finish());
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    expect(remove).toHaveBeenCalledTimes(1);
    // The tab closed without an App-Link callback: the user is told and the
    // button is usable again.
    expect(screen.getByText(/didn't complete/i)).toBeTruthy();
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("button", { name: "Continue in browser" }));
    await waitFor(() => expect(fallback).toHaveBeenCalledTimes(2));
  });

  it("explains the browser fallback before opening it, and can be cancelled", async () => {
    const fallback = vi.fn(async () => {});
    configureAvailable({
      start: async () => { throw Object.assign(new Error(), { kind: "unavailable" }); },
      fallback,
    });
    render(<GoogleSignInButton mode="signin" onDone={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    const offer = await screen.findByRole("status");
    expect(offer.textContent).toMatch(/finish in your browser/i);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fallback).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(fallback).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Continue with Google" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("closes the Custom Tab when the user cancels while the browser is open", async () => {
    const closeBrowser = vi.fn(async () => {});
    const remove = vi.fn();
    configureAvailable({
      start: async () => { throw Object.assign(new Error(), { kind: "unavailable" }); },
      fallback: async () => {},
      closeBrowser,
      onBrowserFinished: async () => remove,
    });
    render(<GoogleSignInButton mode="signin" onDone={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue in browser" }));
    expect(await screen.findByText(/finish signing in with google/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(closeBrowser).toHaveBeenCalledTimes(1));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/finish signing in with google/i)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Continue with Google" }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("invalidates a pending browser attempt when the user cancels before the tab opens", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fallback = vi.fn(async () => { await gate; });
    const closeBrowser = vi.fn(async () => {});
    configureAvailable({
      start: async () => { throw Object.assign(new Error(), { kind: "unavailable" }); },
      fallback,
      closeBrowser,
      onBrowserFinished: async () => () => {},
    });
    render(<GoogleSignInButton mode="signin" onDone={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue in browser" }));
    await waitFor(() => expect(fallback).toHaveBeenCalledTimes(1));
    const guard = (fallback.mock.calls[0] as unknown as [{ isCancelled?: () => boolean }])[0];
    expect(guard?.isCancelled?.()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    // Provider preparation may still be in flight; it has to see the cancel
    // instead of opening a tab with no listener.
    expect(guard?.isCancelled?.()).toBe(true);
    expect(closeBrowser).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(screen.queryByText(/finish signing in with google/i)).toBeNull());
  });

  it("removes the fallback listener and closes the tab when the callback flow unmounts the button", async () => {
    const remove = vi.fn();
    const closeBrowser = vi.fn(async () => {});
    const fallback = vi.fn(async () => {});
    configureAvailable({
      start: async () => { throw Object.assign(new Error(), { kind: "unavailable" }); },
      fallback,
      closeBrowser,
      onBrowserFinished: async () => remove,
    });
    const view = render(<GoogleSignInButton mode="signin" onDone={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue in browser" }));
    await waitFor(() => expect(fallback).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(closeBrowser).toHaveBeenCalledTimes(1);
  });
  it("renders NOTHING when Google auth is unavailable (fail closed)", () => {
    __setGoogleSignInSeams({ strategy: () => "unavailable" });
    const { container } = render(<GoogleSignInButton mode="signin" onDone={() => {}} />);
    expect(container.innerHTML).toBe("");
    expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
  });

  it("renders an accessible, keyboard-focusable button when configured", () => {
    configureAvailable();
    render(<GoogleSignInButton mode="signup" onDone={() => {}} />);
    const button = screen.getByRole("button", { name: "Continue with Google" });
    expect(button.tagName).toBe("BUTTON");
    expect(button.hasAttribute("disabled")).toBe(false);
    button.focus();
    expect(document.activeElement).toBe(button);
  });

  it.each(["signin", "signup"] as const)("uses the unified Google path without signup extras from %s", async mode => {
    const seed = {
      email: "new@example.com",
      name: "New User",
      avatarUrl: null,
      phone: "",
      suggestedUsername: "new_user",
      accountId: "user-new",
    };
    const start = vi.fn(async (_opts: { mode: "signin" | "signup" }) => ({
      idToken: "tok-abc",
      nonce: "nonce-abc",
      email: seed.email,
      name: seed.name,
      avatarUrl: null,
      phone: null,
    }));
    const signIn = vi.fn(async (idToken: string, nonce: string) => {
      expect(idToken).toBe("tok-abc");
      expect(nonce).toBe("nonce-abc");
      return { status: "needsProfile", seed } as const;
    });
    const onDone = vi.fn();
    configureAvailable({ start, signIn });
    render(<GoogleSignInButton mode={mode} onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(start).toHaveBeenCalledWith({ mode: "signin" });
    expect(signIn).toHaveBeenCalledWith("tok-abc", "nonce-abc");
    expect(onDone).toHaveBeenCalledWith({ status: "needsProfile", seed });
  });

  it("disables the button while the exchange is pending (no double submit)", async () => {
    let release!: (value: { idToken: string; nonce: string }) => void;
    const gate = new Promise<{ idToken: string; nonce: string }>((resolve) => {
      release = resolve;
    });
    const onDone = vi.fn();
    const signIn = vi.fn(
      async (): Promise<GoogleSignInOutcome> => ({ status: "authenticated", user: FAKE_USER }),
    );
    configureAvailable({
      start: () => gate,
      signIn,
    });
    render(<GoogleSignInButton mode="signin" onDone={onDone} />);
    const button = screen.getByRole("button", { name: "Continue with Google" });
    fireEvent.click(button);
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(true));
    expect(button.getAttribute("aria-busy")).toBe("true");
    // Second activation while pending must not start a second exchange.
    fireEvent.click(button);
    release({ idToken: "tok-pending", nonce: "nonce-pending" });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(signIn).toHaveBeenCalledWith("tok-pending", "nonce-pending");
  });

  it("stays silent on provider cancel: no error, no onDone, button usable again", async () => {
    const start = vi.fn(async () => {
      const err = new Error("user closed the prompt") as Error & { kind: string };
      err.kind = "cancelled";
      throw err;
    });
    const onDone = vi.fn();
    configureAvailable({ start });
    render(<GoogleSignInButton mode="signin" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    // Settle the rejection into state.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Continue with Google" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "unavailable", pattern: /isn't available/i },
    { kind: "misconfigured", pattern: /isn't set up yet/i },
    { kind: "network", pattern: /connection/i },
    { kind: "unknown", pattern: /failed.*try again/i },
  ])("maps failure kind '$kind' to a human message", async ({ kind, pattern }) => {
    const start = vi.fn(async () => {
      const err = new Error(`raw-${kind}-detail`) as Error & { kind: string };
      err.kind = kind;
      throw err;
    });
    const onDone = vi.fn();
    configureAvailable({
      start,
      // When the browser fallback cannot start either, the same class must
      // still render the same actionable copy.
      fallback: async () => {
        const err = new Error(`fallback-${kind}`) as Error & { kind: string };
        err.kind = kind;
        throw err;
      },
    });
    render(<GoogleSignInButton mode="signin" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    // No-credential classes offer the browser first; the copy is judged on the
    // failure that attempt actually returns.
    if (kind === "unavailable" || kind === "misconfigured") {
      fireEvent.click(await screen.findByRole("button", { name: "Continue in browser" }));
    }
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(pattern);
    // Raw internals must never surface.
    expect(alert.textContent).not.toContain(`raw-${kind}-detail`);
    // Device state is never blamed for any outcome.
    expect(alert.textContent).not.toMatch(/device/i);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("never blames the device for a console-side misconfiguration", async () => {
    const start = vi.fn(async () => {
      const err = new Error("raw-misconfigured-detail") as Error & { kind: string };
      err.kind = "misconfigured";
      throw err;
    });
    const onDone = vi.fn();
    configureAvailable({
      start,
      fallback: async () => {
        const err = new Error("fallback misconfigured") as Error & { kind: string };
        err.kind = "misconfigured";
        throw err;
      },
    });
    render(<GoogleSignInButton mode="signin" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue in browser" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/isn't set up yet/i);
    expect(alert.textContent).not.toMatch(/device/i);
    expect(alert.textContent).not.toContain("raw-misconfigured-detail");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("maps a Supabase rejection to a human message without internals", async () => {
    const onDone = vi.fn();
    configureAvailable({
      start: async () => ({ idToken: "tok-supabase-reject", nonce: "nonce-reject" }),
      signIn: async () => {
        throw new Error("PGRST116 unexpected");
      },
    });
    render(<GoogleSignInButton mode="signin" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/try again/i);
    expect(alert.textContent).not.toContain("PGRST116");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("maps S2 exchange classes to stable copy (provider_rejected / network / rate_limited)", async () => {
    const cases = [
      { kind: "provider_rejected", pattern: /rejected.*try again/i },
      { kind: "network", pattern: /connection/i },
      { kind: "rate_limited", pattern: /wait a moment/i },
    ] as const;
    for (const { kind, pattern } of cases) {
      cleanup();
      __resetGoogleSignInSeams();
      const onDone = vi.fn();
      configureAvailable({
        start: async () => ({ idToken: "tok-cls", nonce: "nonce-cls" }),
        signIn: async () => {
          const err = new Error(`raw-${kind}-detail`) as Error & { kind: string };
          err.kind = kind;
          throw err;
        },
      });
      render(<GoogleSignInButton mode="signin" onDone={onDone} />);
      fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(pattern);
      expect(alert.textContent).not.toContain(`raw-${kind}-detail`);
      expect(alert.textContent).not.toMatch(/device/i);
      expect(onDone).not.toHaveBeenCalled();
    }
  });

  it("offers the system browser when Credential Manager has no usable account", async () => {
    const fallback = vi.fn(async () => {});
    const onDone = vi.fn();
    configureAvailable({
      start: async () => {
        const err = new Error("native-no-credential") as Error & { kind: string };
        err.kind = "unavailable";
        throw err;
      },
      fallback,
    });
    render(<GoogleSignInButton mode="signin" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue in browser" }));
    await waitFor(() => expect(fallback).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("does not open the system browser when the user dismissed the native sheet", async () => {
    const fallback = vi.fn(async () => {});
    configureAvailable({
      start: async () => {
        const err = new Error("dismissed") as Error & { kind: string };
        err.kind = "cancelled";
        throw err;
      },
      fallback,
    });
    render(<GoogleSignInButton mode="signin" onDone={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue with Google" })).toBeTruthy());
    expect(fallback).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stays silent when the seam reports the S2 cancelled_silent class", async () => {
    const onDone = vi.fn();
    configureAvailable({
      start: async () => ({ idToken: "tok-cancel", nonce: "nonce-cancel" }),
      signIn: async () => {
        const err = new Error("raw-cancel-detail") as Error & { kind: string };
        err.kind = "cancelled_silent";
        throw err;
      },
    });
    render(<GoogleSignInButton mode="signin" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Continue with Google" }).hasAttribute("disabled"),
      ).toBe(false),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("never prints the provider token to diagnostics", async () => {
    const logged: unknown[][] = [];
    for (const method of ["log", "warn", "error", "debug", "info"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    const onDone = vi.fn();
    configureAvailable({
      start: async () => ({ idToken: "tok-must-never-appear", nonce: "nonce-must-never-appear" }),
      signIn: async () => {
        throw new Error("boom");
      },
    });
    render(<GoogleSignInButton mode="signin" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    await screen.findByRole("alert");
    const dumped = JSON.stringify(logged);
    expect(dumped).not.toContain("tok-must-never-appear");
    expect(dumped).not.toContain("nonce-must-never-appear");
  });

  it("fails closed when the S1 result carries no nonce: S2 never called, human error, no onDone", async () => {
    const signIn = vi.fn(
      async (): Promise<GoogleSignInOutcome> => ({ status: "authenticated", user: FAKE_USER }),
    );
    configureAvailable({
      start: async () => ({ idToken: "tok-without-nonce", nonce: "" }),
      signIn,
    });
    const onDone = vi.fn();
    render(<GoogleSignInButton mode="signin" onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/failed.*try again/i);
    expect(signIn).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Continue with Google" }).hasAttribute("disabled"),
    ).toBe(false);
  });
});
