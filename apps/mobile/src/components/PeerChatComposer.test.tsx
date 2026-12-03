// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createRef } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { Capacitor } from "@capacitor/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PeerChatComposer, type ChatFileKind } from "./PeerChatComposer";
import { consumeBackIntercept, resetBackInterceptors } from "./backNavigation";
import { pickerBucket, readPickerGeometry, writePickerGeometry } from "./pickerGeometry";
import { handOffText, takePendingTextFor } from "../services/shareTarget";
import type { KlipyItem } from "../services/klipy";

/**
 * Only the provider network is replaced: everything else (the enabled flag, the
 * controller, the tile renderer) stays real, so these cases observe the same
 * panel the app ships.
 */
const { klipySearch } = vi.hoisted(() => ({
  klipySearch: { gifs: vi.fn(), stickers: vi.fn() },
}));

vi.mock("../services/klipy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/klipy")>();
  return {
    ...actual,
    searchKlipyGifs: klipySearch.gifs,
    searchKlipyStickers: klipySearch.stickers,
  };
});

/** One provider result, so the wide card's grid can be observed. */
const KLIPY_ALPHA: KlipyItem = {
  kind: "gifs",
  slug: "alpha",
  title: "Alpha",
  mediaUrl: "https://media.klipy.com/alpha.mp4",
  previewUrl: "https://media.klipy.com/alpha.jpg",
  width: 320,
  height: 180,
  raw: {},
};

const originalWidth = window.innerWidth;

/** The presentation reads this width; a compact one is the docked phone pane. */
function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
}

beforeEach(() => {
  // Every case below that is not about the wide card describes the docked pane,
  // which is the phone surface at every window width.
  setViewportWidth(390);
  // The staged-link slot is module state; a case that stages it always claims
  // it, but drain the known ids so a failed case cannot leak into the next.
  takePendingTextFor("chat");
  takePendingTextFor("other");
});

afterEach(() => {
  cleanup();
  resetBackInterceptors();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setViewportWidth(originalWidth);
});

/** Controlled wrapper: the composer always owns only a draft and callbacks. */
function Harness({ connected = true, voiceAvailable = false, locked = false, userId = null, conversationId, onVoice, onPickKlipy, onFiles, onLocation, initialValue = "Keep draft", onSend }: {
  connected?: boolean;
  voiceAvailable?: boolean;
  locked?: boolean;
  userId?: string | null;
  conversationId?: string;
  onVoice?: () => void;
  onPickKlipy?: (item: { mediaUrl: string }) => void;
  onFiles?: (files: File[], kind: ChatFileKind) => void;
  onLocation?: () => void;
  /** The draft the composer starts with; only an empty one offers the mic. */
  initialValue?: string;
  onSend?: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  return <PeerChatComposer value={value} onChange={setValue} onSend={() => { onSend?.(); setValue(""); }}
    inputRef={createRef()} busy={false} locked={locked} canSend={!!value.trim()}
    photoAllowed={connected} onCamera={() => undefined} onPhotos={() => undefined}
    voiceAvailable={voiceAvailable} onVoice={onVoice} userId={userId} conversationId={conversationId}
    {...(onFiles ? { onFiles } : {})}
    {...(onLocation ? { onLocation } : {})}
    {...(onPickKlipy ? { onPickKlipy: onPickKlipy as never } : {})} />;
}

/** The shortcuts are sticky: expand only when the disclosure is folded. */
function openAttachments() {
  const disclosure = screen.getByRole("button", { name: "Add attachment" });
  if (disclosure.getAttribute("aria-expanded") !== "true") fireEvent.click(disclosure);
  return screen.getByRole("group", { name: "Add attachment" });
}

it("keeps one row of fixed targets: attachment, field, expressions and send", () => {
  render(<Harness />);
  const attach = screen.getByRole("button", { name: "Add attachment" });
  const field = screen.getByRole("textbox", { name: "Message" });
  const expressions = screen.getByRole("button", { name: "Emoji, GIFs and stickers" });
  const send = screen.getByRole("button", { name: "Send message" });
  expect(attach.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(field.compareDocumentPosition(expressions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(expressions.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  // The old cluster of camera/photos/more/sticker/emoji controls is gone.
  expect(screen.queryByRole("button", { name: "Take photo" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Choose photo" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Stickers and GIFs" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Show attachments" })).toBeNull();
});

it("opens every real chat capability from the one disclosure", () => {
  const onFiles = vi.fn();
  const onLocation = vi.fn();
  render(<Harness onFiles={onFiles} onLocation={onLocation} />);
  const strip = openAttachments();
  for (const name of ["Documents", "Photos and videos", "Camera", "Location"]) {
    expect(within(strip).getByRole("button", { name })).toBeTruthy();
  }
  fireEvent.click(within(strip).getByRole("button", { name: "Location" }));
  expect(onLocation).toHaveBeenCalledOnce();
});

it("offers the microphone after the emoji trigger and before Send while the draft is empty", () => {
  const onVoice = vi.fn();
  render(<Harness voiceAvailable onVoice={onVoice} initialValue="" />);
  const expressions = screen.getByRole("button", { name: "Emoji, GIFs and stickers" });
  const voice = screen.getByRole("button", { name: "Record voice message" });
  const send = screen.getByRole("button", { name: "Send message" });
  // DOM order is the tab order: emoji, mic, Send, with no positive tabindex.
  expect(expressions.compareDocumentPosition(voice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(voice.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(expressions.nextElementSibling).toBe(voice);
  expect(voice.nextElementSibling).toBe(send);
  expect(voice.getAttribute("tabindex")).toBeNull();
  expect(voice.className).toContain("fb-peer-icon");
  fireEvent.click(voice);
  expect(onVoice).toHaveBeenCalledOnce();
});

it("folds the microphone away with the first character and back on an empty draft", () => {
  render(<Harness voiceAvailable onVoice={() => undefined} initialValue="" />);
  const field = screen.getByRole("textbox", { name: "Message" });
  expect(screen.getByRole("button", { name: "Record voice message" })).toBeTruthy();
  fireEvent.change(field, { target: { value: "Hello" } });
  expect(screen.queryByRole("button", { name: "Record voice message" })).toBeNull();
  // Whitespace is still an empty draft: only a real character takes the width.
  fireEvent.change(field, { target: { value: "   " } });
  expect(screen.getByRole("button", { name: "Record voice message" })).toBeTruthy();
  fireEvent.change(field, { target: { value: "Hi" } });
  expect(screen.queryByRole("button", { name: "Record voice message" })).toBeNull();
  fireEvent.change(field, { target: { value: "" } });
  expect(screen.getByRole("button", { name: "Record voice message" })).toBeTruthy();
});

it("never offers the microphone without a real recording path", () => {
  // A capability flag alone is not enough: the screen must own the action.
  const withoutHandler = render(<Harness voiceAvailable initialValue="" />);
  expect(screen.queryByRole("button", { name: "Record voice message" })).toBeNull();
  withoutHandler.unmount();

  // An action alone is not a capability.
  render(<Harness voiceAvailable={false} onVoice={() => undefined} initialValue="" />);
  expect(screen.queryByRole("button", { name: "Record voice message" })).toBeNull();
});

it("keeps the microphone inert while the composer is locked", () => {
  render(<Harness voiceAvailable locked onVoice={() => undefined} initialValue="" />);
  expect((screen.getByRole("button", { name: "Record voice message" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps voice out of the attachment tray entirely", () => {
  render(<Harness voiceAvailable onVoice={() => undefined} />);
  const strip = openAttachments();
  expect(within(strip).queryByRole("button", { name: "Voice note" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Voice note" })).toBeNull();
  // The file capabilities the tray owns are untouched.
  for (const name of ["Photos and videos", "Camera"]) {
    expect(within(strip).getByRole("button", { name })).toBeTruthy();
  }
});

it("never moves the picker button or Send when the shortcuts open", () => {
  const view = render(<Harness voiceAvailable onVoice={() => undefined} />);
  const expressions = screen.getByRole("button", { name: "Emoji, GIFs and stickers" });
  const send = screen.getByRole("button", { name: "Send message" });
  openAttachments();
  // Same nodes, still adjacent: the shortcuts take the field's width, not
  // their slots.
  expect(screen.getByRole("button", { name: "Emoji, GIFs and stickers" })).toBe(expressions);
  expect(screen.getByRole("button", { name: "Send message" })).toBe(send);
  expect(expressions.nextElementSibling).toBe(send);
  view.unmount();

  // A read-only conversation keeps the row visible but inert, exactly as the
  // old attachment sheet's row behaved.
  render(<Harness voiceAvailable locked onVoice={() => undefined} />);
  expect((screen.getByRole("button", { name: "Add attachment" }) as HTMLButtonElement).disabled).toBe(true);
});

it("withdraws camera and photos from a request without hiding the shortcuts", () => {
  render(<Harness connected={false} onFiles={() => undefined} />);
  const strip = openAttachments();
  expect((within(strip).getByRole("button", { name: "Photos and videos" }) as HTMLButtonElement).disabled).toBe(true);
  expect((within(strip).getByRole("button", { name: "Camera" }) as HTMLButtonElement).disabled).toBe(true);
  // File types are still reachable: a request can carry a document.
  expect((within(strip).getByRole("button", { name: "Documents" }) as HTMLButtonElement).disabled).toBe(false);
});

it("forwards one merged media pick (videos included) and the documents picker", () => {
  const onFiles = vi.fn();
  render(<Harness onFiles={onFiles} />);
  const strip = openAttachments();
  fireEvent.click(within(strip).getByRole("button", { name: "Photos and videos" }));
  const media = screen.getByLabelText("Choose photos or videos") as HTMLInputElement;
  expect(media.getAttribute("accept")).toBe("image/*,video/*");
  expect(media.multiple).toBe(true);
  // A clip is selectable under "Photos and videos" (chat only).
  fireEvent.change(media, { target: { files: [new File(["a"], "clip.mp4", { type: "video/mp4" })] } });
  expect(onFiles).toHaveBeenCalledTimes(1);
  expect(onFiles.mock.calls.at(-1)?.[1]).toBe("video");
  expect(media.value).toBe("");

  fireEvent.click(within(strip).getByRole("button", { name: "Documents" }));
  const documents = screen.getByLabelText("Choose documents or audio") as HTMLInputElement;
  expect(documents.getAttribute("accept")).toContain("application/pdf");
  // Audio files are documents on the owner's list, not a second capability.
  expect(documents.getAttribute("accept")).toContain("audio/*");
  expect(documents.multiple).toBe(true);
  fireEvent.change(documents, { target: { files: [new File(["a"], "note.m4a", { type: "audio/mp4" })] } });
  expect(onFiles).toHaveBeenCalledTimes(2);
  expect(onFiles.mock.calls.at(-1)?.[1]).toBe("document");
  expect(documents.value).toBe("");
});

it("inserts a picked emoji at the caret through the docked unified picker", () => {
  vi.stubEnv("VITE_KLIPY_API_KEY", "");
  render(<Harness />);
  const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "Hi there" } });
  field.setSelectionRange(2, 2);
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  expect(screen.getByRole("dialog", { name: "Emoji, GIFs and stickers picker" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Emoji" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "party popper" }));
  expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("Hi🎉 there");
  // Picking an emoji leaves the pane open for the next one; it never summons
  // the keyboard underneath the dock.
  expect(screen.getByRole("dialog", { name: "Emoji, GIFs and stickers picker" })).toBeTruthy();
});

it("scopes the remembered pane height to the signed-in account", () => {
  localStorage.clear();
  const bucket = pickerBucket(window.innerWidth, window.innerHeight);
  writePickerGeometry("chat-reader", bucket, { heightPx: 236, widthPx: window.innerWidth });
  render(<Harness userId="chat-reader" />);
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  const pane = screen.getByRole("dialog", { name: "Emoji, GIFs and stickers picker" });
  // The composer hands its reader to the pane, so this account's memory wins.
  // An unwired dock reads the shared "local" bucket and stays at the band.
  expect(pane.style.height).toBe("236px");
  expect(readPickerGeometry("local", bucket)).toBeNull();
  localStorage.clear();
});

it("remembers a used emoji on this device and offers it as a recent", () => {
  localStorage.clear();
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  fireEvent.click(screen.getByRole("button", { name: "party popper" }));
  fireEvent.click(screen.getByRole("button", { name: "Close picker" }));
  expect(screen.queryByRole("dialog", { name: "Emoji, GIFs and stickers picker" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  expect(screen.getByRole("button", { name: "Recent 🎉" })).toBeTruthy();
});

it("keeps GIFs and stickers honest when the provider is not configured", () => {
  vi.stubEnv("VITE_KLIPY_API_KEY", "");
  render(<Harness onPickKlipy={() => undefined} />);
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  fireEvent.click(screen.getByRole("tab", { name: "GIFs" }));
  expect(screen.getByTestId("chat-expression-unavailable")).toBeTruthy();
  expect(screen.getByTestId("chat-expression-unavailable").textContent).toMatch(/aren't available/i);
  expect(screen.queryByTestId("chat-expression-search")).toBeNull();
});

it("folds the shortcuts with Escape, keeps the draft and consumes that press", () => {
  render(<Harness />);
  const strip = openAttachments();
  const photos = within(strip).getByRole("button", { name: "Photos and videos" });
  photos.focus();
  const notCancelled = fireEvent.keyDown(photos, { key: "Escape" });
  expect(screen.queryByRole("group", { name: "Add attachment" })).toBeNull();
  // The conversation owns Escape; an unconsumed press would also leave it.
  expect(notCancelled).toBe(false);
  expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("Keep draft");
  expect(screen.getByRole("button", { name: "Add attachment" })).toBe(document.activeElement);
});

it("closes the docked picker with Android Back, and only while it is open", () => {
  render(<Harness />);
  // Nothing is open: the composer owns no back press at all.
  expect(consumeBackIntercept()).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  expect(screen.getByRole("dialog", { name: "Emoji, GIFs and stickers picker" })).toBeTruthy();
  // The pane is the top layer, so it answers the one press and the
  // conversation underneath never sees it.
  act(() => { expect(consumeBackIntercept()).toBe(true); });
  expect(screen.queryByRole("dialog", { name: "Emoji, GIFs and stickers picker" })).toBeNull();
  expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("Keep draft");
});

it("closes the docked picker with Escape from a tab inside it and consumes the press", () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
  const tab = screen.getByRole("tab", { name: "Stickers" });
  tab.focus();
  const notCancelled = fireEvent.keyDown(tab, { key: "Escape" });
  expect(notCancelled).toBe(false);
  expect(screen.queryByRole("dialog", { name: "Emoji, GIFs and stickers picker" })).toBeNull();
});

/**
 * The picker follows the surface: the phone and the Android app dock it in the
 * keyboard's place, while a wide browser window floats the same content as a
 * card above the composer. These cases pin the switch itself; the card's
 * rendered geometry is a deployed-browser check, not a claim from jsdom.
 */
function openExpressionPicker() {
  fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
}

function floatingCard(): Element | null {
  return document.querySelector('.fb-picker-layer[data-size="expression"]');
}

it("floats the picker as a card with the desktop layout on a wide browser window", () => {
  vi.stubEnv("VITE_KLIPY_API_KEY", "");
  setViewportWidth(1269);
  render(<Harness />);
  openExpressionPicker();

  // Nothing is pushed into the composer's flow: no pane, no resize handle.
  expect(screen.queryByTestId("chat-expression-pane")).toBeNull();
  expect(screen.queryByRole("separator", { name: "Resize picker" })).toBeNull();

  const layer = floatingCard();
  expect(layer).not.toBeNull();
  expect(layer?.getAttribute("data-align")).toBe("end");
  expect(layer?.getAttribute("role")).toBe("dialog");
  expect(layer?.getAttribute("aria-label")).toBe("Emoji, GIFs and stickers picker");

  // Inside, the already-built desktop presentation: chrome at the top, text
  // tabs, and the search pill visible without a click.
  const picker = screen.getByTestId("chat-expression-picker");
  expect(picker.getAttribute("data-dock")).toBe("popover");
  expect(picker.getAttribute("data-layout")).toBe("desktop");
  expect(picker.getAttribute("data-search")).toBe("open");
  const head = picker.querySelector(".fb-expression-head");
  expect(head).not.toBeNull();
  expect(head?.classList.contains("fb-expression-head-top")).toBe(true);
  expect(picker.querySelector(".fb-expression-tabs-top")).not.toBeNull();
});

it("keeps the phone picker docked at a compact width", () => {
  setViewportWidth(390);
  render(<Harness />);
  openExpressionPicker();

  expect(screen.getByTestId("chat-expression-pane")).toBeTruthy();
  expect(screen.getByTestId("chat-expression-picker").getAttribute("data-layout")).toBe("phone");
  expect(floatingCard()).toBeNull();
  // The docked trigger is unchanged: it never promised a dialog.
  expect(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }).getAttribute("aria-haspopup")).toBeNull();
});

it("keeps the Android app's picker docked even on a wide window", () => {
  const native = vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
  setViewportWidth(1269);
  render(<Harness />);
  openExpressionPicker();

  expect(native).toHaveBeenCalled();
  expect(screen.getByTestId("chat-expression-pane")).toBeTruthy();
  expect(screen.getByTestId("chat-expression-picker").getAttribute("data-layout")).toBe("phone");
  expect(floatingCard()).toBeNull();
});

it("lays the floating card's GIF results out in the fixed five-column grid", async () => {
  vi.stubEnv("VITE_KLIPY_API_KEY", "testing-key");
  klipySearch.gifs.mockResolvedValue([KLIPY_ALPHA]);
  setViewportWidth(1269);
  render(<Harness onPickKlipy={() => undefined} />);
  openExpressionPicker();
  fireEvent.click(screen.getByRole("tab", { name: "GIFs" }));

  const tile = await screen.findByTestId("chat-expression-result-alpha");
  expect(tile.closest(".fb-klipy-grid")).not.toBeNull();
  expect(tile.closest(".fb-klipy-masonry")).toBeNull();
});

it("keeps the smile on the floating trigger, and swaps only the docked one", () => {
  setViewportWidth(1269);
  render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Emoji, GIFs and stickers" });
  expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
  const smile = trigger.innerHTML;
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  // Still the smile: this card never stood in for the keyboard.
  expect(trigger.innerHTML).toBe(smile);
  cleanup();

  // The docked pane still speaks the keyboard's language.
  setViewportWidth(390);
  render(<Harness />);
  const dockedTrigger = screen.getByRole("button", { name: "Emoji, GIFs and stickers" });
  const dockedSmile = dockedTrigger.innerHTML;
  fireEvent.click(dockedTrigger);
  expect(dockedTrigger.getAttribute("aria-expanded")).toBe("true");
  expect(dockedTrigger.innerHTML).not.toBe(dockedSmile);
});

it("closes the floating card with Escape or an outside press, back to the trigger", () => {
  setViewportWidth(1269);
  render(<Harness />);
  const trigger = screen.getByRole("button", { name: "Emoji, GIFs and stickers" });

  fireEvent.click(trigger);
  expect(floatingCard()).not.toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(floatingCard()).toBeNull();
  expect(document.activeElement).toBe(trigger);

  fireEvent.click(trigger);
  expect(floatingCard()).not.toBeNull();
  fireEvent.pointerDown(document.body);
  expect(floatingCard()).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("sends a picked GIF from the floating card and closes it back to the trigger", async () => {
  vi.stubEnv("VITE_KLIPY_API_KEY", "testing-key");
  klipySearch.gifs.mockResolvedValue([KLIPY_ALPHA]);
  localStorage.clear();
  const onPickKlipy = vi.fn();
  setViewportWidth(1269);
  render(<Harness onPickKlipy={onPickKlipy} />);
  const trigger = screen.getByRole("button", { name: "Emoji, GIFs and stickers" });
  openExpressionPicker();
  fireEvent.click(screen.getByRole("tab", { name: "GIFs" }));

  const tile = await screen.findByTestId("chat-expression-result-alpha");
  fireEvent.click(tile);
  expect(onPickKlipy).toHaveBeenCalledOnce();
  expect(floatingCard()).toBeNull();
  expect(document.activeElement).toBe(trigger);
  localStorage.clear();
});

/** The production mount: the chat route names the conversation, not a prop. */
function RoutedHarness() {
  const [value, setValue] = useState("");
  return (
    <MemoryRouter initialEntries={["/chats/chat"]}>
      <Routes>
        <Route
          path="/chats/:conversationId"
          element={(
            <PeerChatComposer value={value} onChange={setValue} onSend={() => undefined}
              inputRef={createRef()} busy={false} locked={false} canSend={!!value.trim()}
              photoAllowed onCamera={() => undefined} onPhotos={() => undefined} />
          )}
        />
      </Routes>
    </MemoryRouter>
  );
}

/** The dock window: a different conversation under the same router. */
function DockHarness() {
  const [value, setValue] = useState("");
  return (
    <MemoryRouter initialEntries={["/chats/chat"]}>
      <Routes>
        <Route
          path="/chats/:conversationId"
          element={(
            <section data-surface="dock">
              <PeerChatComposer value={value} onChange={setValue} onSend={() => undefined}
                inputRef={createRef()} busy={false} locked={false} canSend={!!value.trim()}
                photoAllowed onCamera={() => undefined} onPhotos={() => undefined} />
            </section>
          )}
        />
      </Routes>
    </MemoryRouter>
  );
}

describe("staged report link", () => {
  const LINK = "https://findbackapp.social/api/share/5b6f7c8d-1234-4abc-8def-123456789012";

  it("never claims a route link into a dock window for another conversation", () => {
    handOffText("chat", LINK);
    render(<DockHarness />);

    const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    expect(field.value).toBe("");
    // The link is still waiting for the route composer.
    expect(takePendingTextFor("chat")).toBe(LINK);
  });

  it("claims a link for the conversation named by the route", () => {
    handOffText("chat", LINK);
    render(<RoutedHarness />);

    const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    expect(field.value).toBe(LINK);
    expect(document.activeElement).toBe(field);
    expect(takePendingTextFor("chat")).toBeNull();
  });

  it("claims a staged link on mount, fills the draft and focuses the field", () => {
    const onSend = vi.fn();
    handOffText("chat", LINK);
    render(<Harness conversationId="chat" initialValue="" onSend={onSend} />);

    const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    expect(field.value).toBe(LINK);
    expect(document.activeElement).toBe(field);
    // Filling the composer is not sending it.
    expect(onSend).not.toHaveBeenCalled();
    // The slot is empty after the claim, so a remount cannot repeat it.
    expect(takePendingTextFor("chat")).toBeNull();
  });

  it("appends the link after the reader's draft instead of replacing it", () => {
    handOffText("chat", LINK);
    render(<Harness conversationId="chat" initialValue="Still looking" />);

    const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    expect(field.value).toBe(`Still looking\n\n${LINK}`);
  });

  it("claims a link that arrives while the composer is already open", () => {
    render(<Harness conversationId="chat" initialValue="" />);
    const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    expect(field.value).toBe("");

    act(() => { handOffText("chat", LINK); });

    expect(field.value).toBe(LINK);
    expect(document.activeElement).toBe(field);
  });

  it("never takes a link staged for another conversation", () => {
    handOffText("other", LINK);
    render(<Harness conversationId="chat" initialValue="" />);

    const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    expect(field.value).toBe("");
    expect(takePendingTextFor("other")).toBe(LINK);
  });

  it("does not insert the same link twice into one unsent draft", () => {
    handOffText("chat", LINK);
    render(<Harness conversationId="chat" initialValue="" />);
    const field = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    expect(field.value).toBe(LINK);

    act(() => { handOffText("chat", LINK); });

    expect(field.value).toBe(LINK);
  });
});
