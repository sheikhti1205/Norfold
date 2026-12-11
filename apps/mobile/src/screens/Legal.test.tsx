// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/responsive", async (importOriginal) => ({
  ...await importOriginal<typeof import("../components/responsive")>(),
  useViewportWidth: () => 320,
}));

import { CommunityGuidelines, PrivacyPolicy, Terms } from "./Legal";

afterEach(cleanup);

function renderScreen(element: React.ReactElement) {
  render(<MemoryRouter>{element}</MemoryRouter>);
}

/**
 * Every sentence the documents used to promise, and the capability the app
 * does not have. The first draft of these documents promised ratings, report
 * deletion, report editing, chat transcripts in "protected storage" and a
 * shared report that "anyone with the link" can open. None of those shipped,
 * so the copy must not say them again — a promise the app cannot keep is the
 * failure mode this document set must not contain.
 */
const UNBUILT_CAPABILITIES: readonly { pattern: RegExp; missing: string }[] = [
  { pattern: /rate those reports|rate this report|your rating on a report/i, missing: "leaving a rating (the rating write path is revoked)" },
  { pattern: /rating you leave|can see what you rated/i, missing: "a rating that outlives the account, or a per-reader score others can see" },
  { pattern: /rate (a|this|these|that) report/i, missing: "leaving a rating" },
  { pattern: /your rating\b/i, missing: "a rating the reader is told they can still leave" },
  { pattern: /protected storage/i, missing: "chat transcripts written to protected storage (the store is in-memory)" },
  { pattern: /anyone with the link/i, missing: "opening a shared report without an account" },
  { pattern: /by using the app you accept/i, missing: "an acceptance the reader never saw" },
];

describe("legal documents", () => {
  it.each([Terms, PrivacyPolicy, CommunityGuidelines])("hides private utilities on public documents", (Document) => {
    window.history.replaceState({ idx: 0 }, "");
    const { container } = render(<MemoryRouter><Document publicView /></MemoryRouter>);
    expect(container.querySelector('a[href="/search"]')).toBeNull();
    expect(container.querySelector('a[href="/notifications"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Back to Norfold" })).toBeTruthy();
  });

  it.each([Terms, PrivacyPolicy, CommunityGuidelines])("keeps global search and the bell off every legal document", (Document) => {
    const { container } = render(<MemoryRouter><Document /></MemoryRouter>);
    // Settings owns one search in its own chrome; the tree never paints a
    // second global entry or a notification bell.
    expect(container.querySelector('a[href="/search"]')).toBeNull();
    expect(container.querySelector('a[href="/notifications"]')).toBeNull();
  });
  it("distinguishes durable peer messages from ephemeral AI chat and discloses safety retention", () => {
    const { container } = render(<MemoryRouter><PrivacyPolicy /></MemoryRouter>);
    const copy = container.textContent ?? "";
    expect(copy).toMatch(/private messages[^.]*stored on (?:this|your) device/i);
    expect(copy).toMatch(/not end-to-end encrypted/i);
    expect(copy).toMatch(/temporar(?:y|ily)[^.]*deliver/i);
    expect(copy).toMatch(/AI Chat[^.]*memory/i);
    expect(copy).toMatch(/90 days/);
    expect(copy).toMatch(/retain[^.]*safety|safety[^.]*retain/i);
    expect(copy).toMatch(/appeal[^.]*retain|retain[^.]*appeal/i);
  });

  it("describes existing report controls and recovery-linked ratings without promising arbitrary report ratings", () => {
    const { container } = render(<MemoryRouter><Terms /><PrivacyPolicy /></MemoryRouter>);
    const copy = container.textContent ?? "";
    expect(copy).toMatch(/edit or delete your (?:own )?report/i);
    expect(copy).toMatch(/recovery[^.]*rat(?:e|ing)/i);
    expect(copy).not.toMatch(/app does not take new ratings/i);
  });
  it("states what the reader is responsible for on a report", () => {
    renderScreen(<Terms />);
    expect(screen.getByRole("heading", { level: 1, name: "Terms of use" })).toBeTruthy();
    expect(screen.getByText(/you are responsible for what you post/i)).toBeTruthy();
  });

  it("puts meetings between readers on the reader, and promises no safe counterparty", () => {
    const { container } = render(<MemoryRouter><Terms /></MemoryRouter>);
    const copy = container.textContent ?? "";
    expect(copy).toMatch(/arranging a meeting[^.]*is between you and the other person/i);
    expect(copy).toMatch(/do not run background checks/i);
    expect(copy).toMatch(/we do not verify that a reader is who they say they are/i);
    expect(copy).toMatch(/meet somewhere public/i);
    expect(copy).toMatch(/we do not check them/i);
    expect(copy).toMatch(/not responsible for what another reader does or says/i);
    // A blanket "no responsibility for anything" clause is not enforceable
    // against the operator's own negligence, so the document must not make one.
    expect(copy).not.toMatch(/no responsibility (whatsoever|at all|for anything)/i);
    expect(copy).toMatch(/cannot lawfully be limited/i);
    expect(copy).toMatch(/do not affect the rights the law gives you/i);
  });

  it("does not promise moderation tooling the app does not have", () => {
    renderScreen(<Terms />);
    // A promise about enforcement that the app cannot keep is the failure mode
    // this document must not contain.
    expect(screen.queryByText(/we (will )?(remove|moderate|take down) any report/i)).toBeNull();
  });

  it("promises no capability the app does not have", () => {
    const { container } = render(
      <MemoryRouter>
        <Terms />
        <PrivacyPolicy />
        <CommunityGuidelines />
      </MemoryRouter>,
    );
    const text = container.textContent ?? "";
    for (const { pattern, missing } of UNBUILT_CAPABILITIES) {
      expect(text, `the copy must not promise ${missing}`).not.toMatch(pattern);
    }
  });

  it("separates device data from server data and from the cloud provider", () => {
    renderScreen(<PrivacyPolicy />);
    expect(screen.getByRole("heading", { level: 1, name: "Privacy policy" })).toBeTruthy();
    expect(screen.getByText(/stays on your phone/i)).toBeTruthy();
    expect(screen.getByText(/the provider you chose/i)).toBeTruthy();
    expect(screen.getByText(/optional on-device text similarity/i)).toBeTruthy();
  });

  it("describes current preview, search and Drive boundaries without retired AI promises", () => {
    const { container } = render(<MemoryRouter><Terms /><PrivacyPolicy /></MemoryRouter>);
    const copy = container.textContent ?? "";
    expect(copy).toMatch(/limited public preview without an account/i);
    expect(copy).toMatch(/does not reveal contact details or exact location/i);
    expect(copy).toMatch(/optional on-device helpers can suggest report fields such as\s+a title, description and date/i);
    expect(copy).toMatch(/review and edit suggestions; nothing is published\s+automatically/i);
    expect(copy).toMatch(/does not compare or analyze photos/i);
    expect(copy).not.toMatch(/does not[^.]*generate report fields/i);
    expect(copy).toMatch(/optional encrypted Google Drive backup/i);
    expect(copy).toMatch(/web and Android apps/i);
    expect(copy).toMatch(/separate Google account/i);
    expect(copy).toMatch(/needs Google Play services/i);
    // The key is re-issued by the backend, so "only you can open it" would be
    // an overclaim. The document must state what is actually true.
    expect(copy).toMatch(/re-issued to your signed-in devices/i);
    expect(copy).toMatch(/not a zero-knowledge backup/i);
    expect(copy).not.toMatch(/no consumer Drive backup option/i);
    expect(copy).not.toMatch(/not available in the Android app/i);
    expect(copy).not.toMatch(/AI models you downloaded|shared report link requires a Norfold account/i);
  });

  it("names who runs Norfold and how to reach them", () => {
    const { container } = render(<MemoryRouter><PrivacyPolicy /></MemoryRouter>);
    const copy = container.textContent ?? "";
    expect(copy).toMatch(/run by Sheikh Tawsif Bin Aftab/i);
    expect(copy).toMatch(/Settings\s*→\s*Send feedback/);
    expect(copy).toMatch(/developer email address on our Google Play listing/i);
  });

  it("discloses the processor flows the shipped app actually performs", () => {
    const { container } = render(<MemoryRouter><PrivacyPolicy /></MemoryRouter>);
    const copy = container.textContent ?? "";
    expect(copy).toMatch(/Sentry/);
    expect(copy).toMatch(/session replay is off/i);
    expect(copy).toMatch(/do not carry your account identity/i);
    expect(copy).toMatch(/Google Maps SDK/);
    expect(copy).toMatch(/OpenFreeMap/);
    expect(copy).toMatch(/OpenStreetMap raster tiles/);
    expect(copy).toMatch(/tile\.openstreetmap\.org/);
    expect(copy).toMatch(/Nominatim/);
    expect(copy).toMatch(/KLIPY/);
    expect(copy).toMatch(/stable customer identifier derived from your Norfold account id/i);
    expect(copy).toMatch(/Norfold's server fetches that page/i);
    expect(copy).toMatch(/YouTube player or thumbnail/);
    expect(copy).toMatch(/Pinterest embed/);
    expect(copy).toMatch(/Firebase Cloud Messaging/);
  });

  it("covers attachments and voice notes without promising a transcription feature", () => {
    const { container } = render(<MemoryRouter><PrivacyPolicy /></MemoryRouter>);
    const copy = container.textContent ?? "";
    expect(copy).toMatch(/Report photos are stored in a private bucket/i);
    expect(copy).toMatch(/voice notes in a comment/i);
    expect(copy).toMatch(/Voice notes are audio files/i);
    expect(copy).toMatch(/does not transcribe them/i);
  });

  it("describes support feedback and its attachments", () => {
    const { container } = render(<MemoryRouter><PrivacyPolicy /></MemoryRouter>);
    const copy = container.textContent ?? "";
    expect(copy).toMatch(/Support feedback you send/i);
    expect(copy).toMatch(/Attached files go to a private bucket/i);
    expect(copy).toMatch(/no public link/i);
    expect(copy).toMatch(/Feedback and its files are deleted with your account/i);
  });

  it("discloses the optional account links and the AI report boundary", () => {
    const { container } = render(<MemoryRouter><PrivacyPolicy /></MemoryRouter>);
    const copy = container.textContent ?? "";
    expect(copy).toMatch(/sign in with an email address and password, or with Google/i);
    expect(copy).toMatch(/Linking Telegram is optional/i);
    expect(copy).toMatch(/phone number Telegram confirms/i);
    expect(copy).toMatch(/fingerprint of that answer/i);
    expect(copy).toMatch(/your provider key is kept on this device/i);
    expect(copy).not.toMatch(/we sell (your )?data|share .* for advertising targeting/i);
  });

  it("says how a reader removes their own data", () => {
    renderScreen(<PrivacyPolicy />);
    expect(screen.getByText(/delete your account/i)).toBeTruthy();
    expect(screen.getByText(/delete your own comments/i)).toBeTruthy();
  });

  it("links a reader who cannot sign in to the public deletion request page", () => {
    renderScreen(<PrivacyPolicy />);
    const link = screen.getByRole("link", { name: "request deletion without signing in" });
    expect(link.getAttribute("href")).toBe("/delete-account");
  });

  it("keeps the community rules about behaviour, not about enforcement", () => {
    renderScreen(<CommunityGuidelines />);
    expect(screen.getByRole("heading", { level: 1, name: "Community guidelines" })).toBeTruthy();
    expect(screen.getByText(/search before you post/i)).toBeTruthy();
    expect(screen.getByText(/photos you took yourself/i)).toBeTruthy();
  });

  it("points every document back to Settings", () => {
    renderScreen(<Terms />);
    expect(screen.getByRole("button", { name: /back to settings/i })).toBeTruthy();
  });
});
