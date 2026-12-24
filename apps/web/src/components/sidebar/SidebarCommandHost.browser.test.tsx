import { useRef } from "react";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { requestStableUpdateFocus, useSidebarCommandTarget } from "./SidebarCommandHost";

function SidebarStub() {
  const searchInputRef = useRef<HTMLInputElement>(null);
  useSidebarCommandTarget({
    searchInputRef,
    openProjectFilter: () => {},
    projectScopeItems: [],
  });
  return (
    <>
      <input ref={searchInputRef} aria-label="Search" />
      <button type="button" data-stable-update-trigger="true">
        Update
      </button>
    </>
  );
}

it("focuses Update once a sidebar that was inert when asked can take focus", async () => {
  await using mounted = await render(
    <div data-testid="workspace" inert>
      <SidebarStub />
    </div>,
  );
  const update = mounted.getByText("Update");

  requestStableUpdateFocus();
  await expect.element(update).not.toHaveFocus();

  mounted.getByTestId("workspace").element().removeAttribute("inert");
  await expect.element(update).toHaveFocus();
});
