import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { SidebarSearchResultRow } from "./SidebarThreadRow";

it("keeps search focus on click and accepts each dropped file only once", async () => {
  const onSelect = vi.fn();
  const onFileDropThreads = vi.fn();
  await using screen = await render(
    <>
      <input aria-label="Search threads" />
      <ul role="listbox">
        <SidebarSearchResultRow
          isSettled={false}
          thread={makeThreadFixture({ title: "Invoice export" })}
          project={null}
          projectDisplayName={null}
          environmentLabel={null}
          environmentMachine="server"
          providerEntryByInstanceId={new Map()}
          isHighlighted={false}
          scrollIntoView={false}
          isRouteActive={false}
          resultId="result-0"
          resultIndex={0}
          searchMatch={null}
          searchQuery="invoice"
          onHighlight={() => {}}
          onSelect={onSelect}
          onContextMenu={() => {}}
          onFileDropThreads={onFileDropThreads}
        />
      </ul>
    </>,
  );
  const search = screen.getByRole("textbox", { name: "Search threads" });
  await userEvent.click(search);
  await userEvent.click(screen.getByRole("option"));
  expect(onSelect).toHaveBeenCalledOnce();
  // A focused result would take focus from the search box, and its recovery scrolls the list.
  await expect.element(search).toHaveFocus();
  const dataTransfer = new DataTransfer();
  const file = new File(["test"], "invoice.txt", { type: "text/plain" });
  dataTransfer.items.add(file);
  await act(() => {
    screen
      .getByRole("option")
      .element()
      .dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  });
  expect(onFileDropThreads).toHaveBeenCalledExactlyOnceWith(expect.anything(), [file]);
});
