// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const profileProps = vi.hoisted(() => ({ startEditing: undefined as boolean | undefined }));

vi.mock("./Profile", () => ({
  Profile: ({ startEditing }: { startEditing?: boolean }) => {
    profileProps.startEditing = startEditing;
    return <p>Profile surface</p>;
  },
}));

import { ProfileEdit } from "./ProfileEdit";

afterEach(cleanup);

/**
 * `/profile/edit` is a compatibility address, not a second editor. It must open
 * the same inline editor on the Profile surface so bookmarks, auth return URLs
 * and the Settings window all land on one editing experience.
 */
describe("ProfileEdit compatibility route", () => {
  it("opens the inline editor on the Profile surface", () => {
    render(
      <MemoryRouter initialEntries={["/profile/edit"]}>
        <ProfileEdit />
      </MemoryRouter>,
    );
    expect(screen.getByText("Profile surface")).toBeTruthy();
    expect(profileProps.startEditing).toBe(true);
  });
});
