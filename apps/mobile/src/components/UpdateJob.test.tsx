// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { UpdateJob } from "./UpdateJob";
import type { AppUpdateState } from "../services/updates/native";
afterEach(cleanup);
function show(state: AppUpdateState, options: { versionName?: string; bytes?: number; downloadable?: boolean } = {}) {
  const actions={install:vi.fn(),cancel:vi.fn(),permission:vi.fn(),retry:vi.fn()};
  render(<UpdateJob state={state} versionName={options.versionName} bytes={options.bytes} downloadable={options.downloadable}
    onInstall={actions.install} onCancel={actions.cancel} onPermission={actions.permission} onRetry={actions.retry}
    onCheck={vi.fn()}/>);
  return actions;
}
describe("explicit Android update job controls",()=>{
  it("reports bounded progress without claiming installation",()=>{
    show({kind:"downloading",releaseId:"test",received:5_000_000,total:20_000_000,revision:1});
    expect(screen.getByRole("progressbar").getAttribute("value")).toBe("5000000");
    expect(screen.queryByRole("button",{name:"Install update"})).toBeNull();
    expect(screen.getByRole("button",{name:"Cancel download"})).toBeTruthy();
  });
  it("requires separate actions for installation and unknown-source Settings",()=>{
    const actions=show({kind:"needs-permission",releaseId:"test",revision:1});
    expect(actions.permission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"Open Android settings"}));expect(actions.permission).toHaveBeenCalledOnce();
    expect(screen.getByText(/Android asks you to allow updates from Norfold/)).toBeTruthy();
  });
  it.each(["verifying","ready","needs-confirmation","installing","installed","cancelled","failed"] as const)("renders %s with truthful next actions",kind=>{
    show(kind==="failed"?{kind,releaseId:"test",code:"signature",retryable:false,revision:1}:{kind,releaseId:"test",revision:1});
    expect(screen.getByRole("status").textContent).not.toContain("signature");
    if(kind==="ready")expect(screen.getByRole("button",{name:"Install update"})).toBeTruthy();
    if(kind==="needs-confirmation")expect(screen.getByRole("button",{name:"Continue installation"})).toBeTruthy();
    if(kind==="installed")expect(screen.getByText(/This device is running the updated app/)).toBeTruthy();
  });
});

describe("one row, one stable status, one transfer indicator", () => {
  it("keeps the byte counter outside the live status line", () => {
    show({kind:"downloading",releaseId:"test",received:5_000_000,total:20_000_000,revision:1});
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Downloading update… You can keep using Norfold.");
    // A per-byte counter inside role=status would re-announce on every tick.
    expect(status.textContent).not.toMatch(/MB|%/);
    expect(screen.getByText("5.0 MB of 20.0 MB · 25%")).toBeTruthy();
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
  });

  it("shows verification as an indeterminate check, never a fake percentage", () => {
    show({kind:"verifying",releaseId:"test",revision:1});
    expect(screen.queryByRole("progressbar")).toBeNull();
    const tile = document.querySelector(".fb-setting-icon");
    expect(tile?.querySelector("svg.fb-updates-spin")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Checking the update before it can be installed…");
  });

  it("separates a checked download from the install action", () => {
    const actions = show({kind:"ready",releaseId:"test",revision:1}, { versionName:"0.15.0-beta.1", bytes:35_300_000 });
    expect(screen.getByText(/Download checked\./)).toBeTruthy();
    expect(screen.getByText("35.3 MB downloaded")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Install update"}));
    expect(actions.install).toHaveBeenCalledOnce();
  });

  it("keeps one settings-row shape with a single icon and action slot", () => {
    show({kind:"downloading",releaseId:"test",received:5_000_000,total:20_000_000,revision:1});
    const row = screen.getByTestId("update-job");
    expect(row.classList.contains("fb-settings-row")).toBe(true);
    expect(row.querySelectorAll(".fb-setting-icon")).toHaveLength(1);
    expect(row.querySelectorAll(".fb-update-job-actions")).toHaveLength(1);
    // Cancel is secondary; the transfer itself is the operation.
    expect(row.querySelectorAll("button")).toHaveLength(1);
  });
});

describe("settled failures and cancellations offer a real next step", () => {
  it("offers one retry for a retryable transfer failure", () => {
    const actions = show({kind:"failed",releaseId:"test",code:"network",retryable:true,revision:1}, { downloadable:true });
    fireEvent.click(screen.getByRole("button",{name:"Try again"}));
    expect(actions.retry).toHaveBeenCalledOnce();
  });

  it("offers install retry, a fresh download, and discard for a retained APK", () => {
    const actions = show({
      kind:"failed",releaseId:"test",code:"install-aborted",retryable:false,retryInstall:true,revision:1,
    }, { downloadable:true });
    fireEvent.click(screen.getByRole("button",{name:"Retry installation"}));
    fireEvent.click(screen.getByRole("button",{name:"Download again"}));
    fireEvent.click(screen.getByRole("button",{name:"Discard download"}));
    expect(actions.install).toHaveBeenCalledOnce();
    expect(actions.retry).toHaveBeenCalledOnce();
    expect(actions.cancel).toHaveBeenCalledOnce();
  });

  it("does not promise a retry when the build cannot be installed over this app", () => {
    show({kind:"failed",releaseId:"test",code:"signature",retryable:false,revision:1});
    expect(screen.queryByRole("button",{name:"Try again"})).toBeNull();
    expect(screen.getByText(/Check for updates again/)).toBeTruthy();
  });

  it("offers the download again after a cancel", () => {
    const actions = show({kind:"cancelled",releaseId:"test",revision:1}, { downloadable:true });
    expect(screen.getByRole("status").textContent).toBe("Update cancelled. You can download it again when you're ready.");
    fireEvent.click(screen.getByRole("button",{name:"Download again"}));
    expect(actions.retry).toHaveBeenCalledOnce();
  });

  it("labels a stale-catalogue retry as a fresh check, never a dead download", () => {
    const actions = show({kind:"cancelled",releaseId:"test",revision:1}, { downloadable:false });
    expect(screen.queryByRole("button",{name:"Download again"})).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Update cancelled. Check for updates again when you're ready.");
    fireEvent.click(screen.getByRole("button",{name:"Check again"}));
    expect(actions.retry).toHaveBeenCalledOnce();
  });

  it("keeps Settings escape, explicit install retry and cancel together", () => {
    const actions = show({kind:"needs-permission",releaseId:"test",revision:1});
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Open Android settings",
      "Install update",
      "Cancel update",
    ]);
    fireEvent.click(screen.getByRole("button",{name:"Install update"}));
    expect(actions.install).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button",{name:"Cancel update"}));
    expect(actions.cancel).toHaveBeenCalledOnce();
  });

  it("allows abandoning an install the system is still processing", () => {
    // AppUpdateEngine.cancel settles any active job, including installing, and
    // abandons the owned PackageInstaller session.
    const actions = show({kind:"installing",releaseId:"test",revision:1});
    fireEvent.click(screen.getByRole("button",{name:"Cancel update"}));
    expect(actions.cancel).toHaveBeenCalledOnce();
  });
});

describe("failed download copy names the cause from the native code",()=>{
  function copy(code: string): string | null {
    show({kind:"failed",releaseId:"test",code,retryable:false,revision:1});
    return screen.getByRole("status").textContent;
  }
  it.each([
    ["network", "The connection dropped during the download. Try again."],
    ["interrupted", "The download was interrupted before it finished."],
    ["expired", "This download expired. Get a fresh copy to continue."],
  ])("reports the cause of a %s download failure", (code, expected) => {
    expect(copy(code)).toBe(expected);
  });
  it("reports a shortage of free space",()=>{
    expect(copy("storage")).toBe("There isn't enough free space for this update. Free some space and try again.");
  });
  it.each([
    ["permission", "Android needs permission to install updates from Norfold. Allow it, then try again."],
    ["installer", "Android couldn't install the update."],
  ])("distinguishes platform install failures: %s", (code, expected) => {
    expect(copy(code)).toBe(expected);
  });
  it("prompts for fresh bytes after an invalid download",()=>{
    expect(copy("integrity")).toBe("The downloaded file failed verification. Download a fresh copy.");
  });
  it.each(["signature","identity","compatibility","version"])("reports %s as not installable over this build",code=>{
    expect(copy(code)).toBe("This build can't be installed over the current app. Check for updates again.");
  });
  it.each(["origin","metadata"])("reports %s as unverified",code=>{
    expect(copy(code)).toBe("This update couldn't be verified. Check for updates again.");
  });
  it.each(["unavailable","unexpected"])("falls back to the generic sentence for %s",code=>{
    expect(copy(code)).toBe("The update couldn't finish. You can check again or retry the download.");
  });
});
