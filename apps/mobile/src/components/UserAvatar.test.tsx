// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { ChatIdentity } from "./ChatIdentity";
import { UserAvatar } from "./UserAvatar";

afterEach(cleanup);

describe("UserAvatar", () => {
  it("renders the avatar image when a URL is provided", () => {
    const { container } = render(
      <UserAvatar avatarUrl="https://example.com/a.png" username="tester" />,
    );
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://example.com/a.png");
  });

  it("derives initials from the username when there is no image", () => {
    render(<UserAvatar username="tester" />);
    expect(screen.getByText("TE")).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
  });

  it("falls back to initials when the image fails to load (never a broken image)", () => {
    const { container } = render(
      <UserAvatar avatarUrl="https://example.com/broken.png" username="tester" />,
    );
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("TE")).toBeTruthy();
    expect(screen.getByTestId("user-avatar").textContent).toBe("TE");
  });

  it("tries a replacement URL after an image failure", () => {
    const view = render(<UserAvatar avatarUrl="broken.png" username="tester" />);
    fireEvent.error(view.container.querySelector("img")!);
    expect(screen.getByText("TE")).toBeTruthy();
    view.rerender(<UserAvatar avatarUrl="fixed.png" username="tester" />);
    // A relative value is resolved before it reaches <img src>.
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe(
      new URL("fixed.png", window.location.origin).href,
    );
  });

  it("retries a transient failure on the same URL and keeps the fallback painted until it loads", () => {
    const broken = "https://example.com/flaky.png";
    const { container } = render(<UserAvatar avatarUrl={broken} username="tester" />);
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("TE")).toBeTruthy();

    // Recovery signal, same URL, no reload.
    act(() => { window.dispatchEvent(new Event("online")); });
    const retry = container.querySelector("img");
    expect(retry?.getAttribute("src")).toBe(broken);
    // The fallback is still painted while the retry is in flight.
    expect(screen.getByText("TE")).toBeTruthy();

    fireEvent.load(retry!);
    expect(screen.getByTestId("user-avatar").querySelector("img")?.getAttribute("src")).toBe(broken);
    expect(screen.queryByText("TE")).toBeNull();
  });

  it("does not carry a spent retry budget to a different URL", () => {
    const view = render(<UserAvatar avatarUrl="stale.png" username="tester" />);
    fireEvent.error(view.container.querySelector("img")!);
    act(() => { window.dispatchEvent(new Event("online")); });
    fireEvent.error(view.container.querySelector("img")!);
    expect(view.container.querySelector("img")).toBeNull();

    view.rerender(<UserAvatar avatarUrl="fresh.png" username="tester" />);
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe(
      new URL("fresh.png", window.location.origin).href,
    );
  });

  it("retries a broken URL at most once and never loops", () => {
    vi.useFakeTimers();
    try {
      const broken = "https://example.com/broken.png";
      const { container } = render(<UserAvatar avatarUrl={broken} username="tester" />);
      const attempts: Array<string | null> = [];
      const failCurrent = () => {
        const img = container.querySelector("img");
        attempts.push(img?.getAttribute("src") ?? null);
        fireEvent.error(img!);
      };

      failCurrent();
      expect(container.querySelector("img")).toBeNull();
      act(() => { window.dispatchEvent(new Event("online")); });
      expect(container.querySelector("img")?.getAttribute("src")).toBe(broken);
      failCurrent();
      expect(container.querySelector("img")).toBeNull();

      // Repeated recovery signals and a long wait must not start another load.
      act(() => { window.dispatchEvent(new Event("online")); });
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(container.querySelector("img")).toBeNull();
      expect(attempts).toEqual([broken, broken]);
      expect(screen.getByText("TE")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the conversation header photo inside the avatar tile", () => {
    render(
      <MemoryRouter>
        <ChatIdentity peerId="peer" username="peer_name" name="peer_name" status="Friends" avatarUrl="https://example.com/header.png" />
      </MemoryRouter>,
    );
    const avatar = screen.getByTestId("user-avatar");
    expect(avatar.querySelector("img")?.getAttribute("src")).toBe("https://example.com/header.png");
  });

  it("renders a generic glyph when there is no username and no image", () => {
    const { container } = render(<UserAvatar username="" />);
    expect(container.querySelector("svg")).toBeTruthy();
  });

  it("falls back to the generic glyph when a nameless image fails", () => {
    const { container } = render(
      <UserAvatar avatarUrl="https://example.com/x.png" username={null} />,
    );
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("svg")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("applies the requested size in pixels", () => {
    const { container } = render(<UserAvatar username="tester" size={72} />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.style.width).toBe("72px");
    expect(root.style.height).toBe("72px");
  });

  it("is decorative (hidden from assistive tech) since names sit adjacent", () => {
    const { container } = render(<UserAvatar username="tester" />);
    expect((container.firstElementChild as HTMLElement).getAttribute("aria-hidden")).toBe("true");
  });
});
