// @vitest-environment jsdom

import { useState, type FormEvent } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DayframePaletteKey } from "@dayframe/shared";
import type { CategoryRow } from "@/lib/queries";
import { CategoryPicker, type CreateCategoryOutcome } from "./CategoryPicker";

const workCategory: CategoryRow = {
  id: "20000000-0000-4000-8000-000000000001",
  name: "Work",
  color: "blue",
  isPinned: true
};
const writingCategory: CategoryRow = {
  id: "20000000-0000-4000-8000-000000000002",
  name: "Writing",
  color: "purple",
  isPinned: false
};

describe("CategoryPicker", () => {
  afterEach(() => cleanup());

  it("prevents blank and duplicate names and gives Escape back to the picker before closing it", async () => {
    const create = vi.fn<(name: string, color?: DayframePaletteKey, icon?: string) => Promise<CreateCategoryOutcome>>();
    render(<PickerHarness create={create} />);
    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: /No activity/ });

    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: "Create new activity" }));
    const dialog = screen.getByRole("dialog", { name: "Create new activity" });
    const input = within(dialog).getByRole("textbox", { name: "Name" });
    const colorTrigger = within(dialog).getByRole("button", { name: /Choose activity colour/ });
    expect(input.closest(".category-picker-create-name-control")?.contains(colorTrigger)).toBe(true);
    expect(within(dialog).queryByText("Colour")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect((await within(dialog).findByRole("alert", undefined, { timeout: 3000 })).textContent).toContain("Enter an activity name.");
    expect(create).not.toHaveBeenCalled();

    await user.type(input, "work");
    await user.keyboard("{Enter}");
    expect((await within(dialog).findByRole("alert", undefined, { timeout: 3000 })).textContent).toContain("already exists");
    expect(create).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "Create new activity" })));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    await user.click(screen.getByRole("option", { name: "Create new activity" }));
    const reopenedDialog = screen.getByRole("dialog", { name: "Create new activity" });
    await waitFor(() => expect(document.activeElement).toBe(within(reopenedDialog).getByRole("textbox", { name: "Name" })));
    await user.tab();
    expect(document.activeElement).toBe(within(reopenedDialog).getByRole("button", { name: /Choose activity colour/ }));
    await user.tab();
    expect(document.activeElement).toBe(within(reopenedDialog).getByRole("button", { name: /Choose activity icon/ }));
    await user.tab();
    expect(document.activeElement).toBe(within(reopenedDialog).getByRole("button", { name: "Cancel" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "Create new activity" })));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("preserves the surrounding draft after failure, retries, selects the category, and publishes it to another picker", async () => {
    const create = vi.fn<(name: string, color?: DayframePaletteKey, icon?: string) => Promise<CreateCategoryOutcome>>()
      .mockResolvedValueOnce({ ok: false, error: "Category creation failed. Try again." })
      .mockResolvedValueOnce({ ok: true, category: writingCategory });
    const submit = vi.fn((event: FormEvent) => event.preventDefault());
    render(<PickerHarness create={create} onSubmit={submit} secondPicker />);
    const user = userEvent.setup();
    const description = screen.getByLabelText("Description") as HTMLInputElement;
    const tags = screen.getByLabelText("Tags") as HTMLInputElement;
    const start = screen.getByLabelText("Start") as HTMLInputElement;
    const finish = screen.getByLabelText("Finish") as HTMLInputElement;
    await user.type(description, "Draft proposal");
    await user.type(tags, "planning, client");
    await user.clear(start);
    await user.type(start, "2026-08-11T09:15");
    await user.clear(finish);
    await user.type(finish, "2026-08-11T10:45");

    const firstTrigger = screen.getByTestId("first-picker").querySelector("button") as HTMLButtonElement;
    await user.click(firstTrigger);
    await user.click(screen.getByRole("option", { name: "Create new activity" }));
    const input = screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
    await user.type(input, "  Writing  ");
    await user.keyboard("{Enter}");

    expect((await screen.findByRole("alert", undefined, { timeout: 3000 })).textContent).toContain("Category creation failed");
    expect(input.value).toBe("  Writing  ");
    expect(document.activeElement).toBe(input);
    expect(description.value).toBe("Draft proposal");
    expect(tags.value).toBe("planning, client");
    expect(start.value).toBe("2026-08-11T09:15");
    expect(finish.value).toBe("2026-08-11T10:45");
    expect(submit).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    await waitFor(() => expect(firstTrigger.textContent).toContain("Writing"));
    expect(create).toHaveBeenNthCalledWith(1, "Writing", undefined, "writing");
    expect(create).toHaveBeenNthCalledWith(2, "Writing", undefined, "writing");
    expect(submit).not.toHaveBeenCalled();

    // The first picker hands focus back a frame after it closes; opening the second before then would close it again.
    await waitFor(() => expect(document.activeElement).toBe(firstTrigger));
    const secondTrigger = screen.getByTestId("second-picker").querySelector("button") as HTMLButtonElement;
    await user.click(secondTrigger);
    expect(screen.getByRole("option", { name: "Writing" })).not.toBeNull();
  });

  it("shows the name's suggested icon, else the neutral Other, and lets the user change it before Create (Trello D item 11)", async () => {
    const create = vi.fn<(name: string, color?: DayframePaletteKey, icon?: string) => Promise<CreateCategoryOutcome>>()
      .mockResolvedValueOnce({ ok: true, category: { ...writingCategory, name: "Zorblax" } });
    render(<PickerHarness create={create} portal />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /No activity/ }));
    await user.click(screen.getByRole("option", { name: "Create new activity" }));
    const dialog = screen.getByRole("dialog", { name: "Create new activity" });
    const input = within(dialog).getByRole("textbox", { name: "Name" });
    const iconTrigger = () => within(dialog).getByRole("button", { name: /Choose activity icon/ });
    await user.type(input, "Gym");
    expect(iconTrigger().getAttribute("aria-label")).toBe("Choose activity icon, currently Exercise");
    await user.clear(input);
    await user.type(input, "Zorblax");
    expect(iconTrigger().getAttribute("aria-label")).toBe("Choose activity icon, currently Other");
    await user.click(iconTrigger());
    expect(iconTrigger().getAttribute("aria-expanded")).toBe("true");
    // A radio group with one Tab stop: focus lands on the checked icon; arrows move the choice
    // (wrapping), and Escape closes the icons first, keeping the draft (Codex r1 on #593).
    const other = within(dialog).getByRole("radio", { name: "Other" });
    await waitFor(() => expect(document.activeElement).toBe(other));
    expect(other.getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getAllByRole("radio").filter((radio) => radio.tabIndex === 0)).toEqual([other]);
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(within(dialog).getByRole("radio", { name: "Work" }));
    expect(within(dialog).getByRole("radio", { name: "Work" }).getAttribute("aria-checked")).toBe("true");
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(other);
    await user.keyboard("{Escape}");
    expect(within(dialog).queryByRole("radiogroup", { name: "Activity icon" })).toBeNull();
    expect(document.activeElement).toBe(iconTrigger());
    expect((input as HTMLInputElement).value).toBe("Zorblax");
    // From the Name field too: Escape closes the open icons and keeps the draft (Codex r2 on #593).
    await user.click(iconTrigger());
    await user.click(input);
    await user.keyboard("{Escape}");
    expect(within(dialog).queryByRole("radiogroup", { name: "Activity icon" })).toBeNull();
    expect((input as HTMLInputElement).value).toBe("Zorblax");
    await user.click(iconTrigger());
    await user.click(within(dialog).getByRole("radio", { name: "Boat" }));
    expect(within(dialog).queryByRole("radiogroup", { name: "Activity icon" })).toBeNull();
    expect(iconTrigger().getAttribute("aria-label")).toBe("Choose activity icon, currently Boat");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(create).toHaveBeenCalledWith("Zorblax", undefined, "boat"));
  });

  it("lets the user choose a shared palette colour, preserves it after failure, and stages Escape locally", async () => {
    const create = vi.fn<(name: string, color?: DayframePaletteKey, icon?: string) => Promise<CreateCategoryOutcome>>()
      .mockResolvedValueOnce({ ok: false, error: "Category creation failed. Try again." })
      .mockResolvedValueOnce({
        ok: true,
        category: { ...writingCategory, color: "blue" }
      });
    render(<PickerHarness create={create} portal />);
    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: /No activity/ });

    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: "Create new activity" }));
    const dialog = screen.getByRole("dialog", { name: "Create new activity" });
    const input = within(dialog).getByRole("textbox", { name: "Name" });
    await user.type(input, "Deep Work");
    const colorTrigger = within(dialog).getByRole("button", { name: /Choose activity colour/ });
    await user.click(colorTrigger);

    const colorMenu = screen.getByRole("listbox", { name: "Activity colour" });
    expect(colorMenu.parentElement).toBe(document.body);
    expect(within(colorMenu).getAllByRole("option")).toHaveLength(30);
    const blue = colorMenu.querySelector<HTMLButtonElement>('[data-color="blue"]');
    expect(blue).not.toBeNull();
    await user.click(blue!);
    await waitFor(() => expect(document.activeElement).toBe(colorTrigger));
    expect(colorTrigger.getAttribute("aria-label")).toContain("currently Blue");

    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    expect((await within(dialog).findByRole("alert", undefined, { timeout: 3000 })).textContent).toContain("Category creation failed");
    expect((input as HTMLInputElement).value).toBe("Deep Work");
    expect(colorTrigger.getAttribute("aria-label")).toContain("currently Blue");
    expect(create).toHaveBeenNthCalledWith(1, "Deep Work", "blue", "focus");

    await user.click(colorTrigger);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox", { name: "Activity colour" })).toBeNull());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("dialog", { name: "Create new activity" })).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(colorTrigger));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "Create new activity" })));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  });

  it.each(["trigger", "name"])("keeps the draft when Escape reaches the %s before palette focus", async (focus) => {
    render(<PickerHarness create={vi.fn()} portal />);
    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: /No activity/ });
    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: "Create new activity" }));
    const dialog = screen.getByRole("dialog", { name: "Create new activity" });
    const name = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" });
    const color = within(dialog).getByRole("button", { name: /Choose activity colour/ });
    await waitFor(() => expect(document.activeElement).toBe(name));
    fireEvent.change(name, { target: { value: "Deep Work" } });

    const frames: FrameRequestCallback[] = [];
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
    try {
      const priorFocus = focus === "trigger" ? color : name;
      priorFocus.focus();
      fireEvent.click(color);
      expect(screen.getByRole("listbox", { name: "Activity colour" })).toBeTruthy();
      expect(document.activeElement).toBe(priorFocus);

      fireEvent.keyDown(priorFocus, { key: "Escape" });
      expect(screen.queryByRole("listbox", { name: "Activity colour" })).toBeNull();
      expect(screen.getByRole("dialog", { name: "Create new activity" })).toBe(dialog);
      expect(name.value).toBe("Deep Work");
      act(() => frames.splice(0).forEach((callback) => callback(0)));
      expect(document.activeElement).toBe(color);

      fireEvent.keyDown(color, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Create new activity" })).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
    } finally {
      frame.mockRestore();
    }
  });

  it("renders the selected activity colour as a real dot in compact picker triggers", () => {
    render(<PickerHarness create={vi.fn()} initialSecondSelectedId={workCategory.id} secondPicker />);
    const trigger = screen.getByTestId("second-picker").querySelector<HTMLButtonElement>('button[aria-haspopup]');
    const value = trigger?.querySelector(".category-picker-trigger-value");
    const dot = value?.querySelector<HTMLElement>(".calendar-compact-category-dot");

    expect(value).not.toBeNull();
    expect(value?.textContent).toContain("Work");
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute("aria-hidden")).toBe("true");
  });

  it("portals the menu to the body without losing panel-aware focus and outside-click handling", async () => {
    render(<PickerHarness create={vi.fn()} portal />);
    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: /No activity/ });
    const field = screen.getByTestId("first-picker");

    await user.click(trigger);
    const menu = document.getElementById("first-category-menu");
    expect(menu?.parentElement).toBe(document.body);
    expect(field.contains(menu)).toBe(false);
    expect(menu?.classList.contains("time-entry-quick-editor-nested-surface")).toBe(true);

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "No activity" }));
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "Create new activity" }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "After picker" }));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    await user.click(trigger);

    const work = screen.getByRole("option", { name: "Work" });
    work.focus();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.mouseDown(work);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  });

  it("portals into the nearest native dialog and owns Escape before the outer editor", async () => {
    const onOuterKeyDown = vi.fn();
    render(<PickerHarness create={vi.fn()} nativeDialog onOuterKeyDown={onOuterKeyDown} portal />);
    const user = userEvent.setup();
    const outerDialog = screen.getByRole("dialog", { name: "Add Time" });
    const trigger = screen.getByRole("button", { name: /No activity/ });

    await user.click(trigger);
    const menu = document.getElementById("first-category-menu");
    expect(menu?.parentElement).toBe(outerDialog);
    expect(screen.getByTestId("first-picker").contains(menu)).toBe(false);

    await user.click(screen.getByRole("option", { name: "Create new activity" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "Create new activity" })));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(onOuterKeyDown).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
    expect(onOuterKeyDown).not.toHaveBeenCalled();
  });
});

function PickerHarness({
  create,
  initialSecondSelectedId = "",
  nativeDialog = false,
  onSubmit,
  onOuterKeyDown,
  portal = false,
  secondPicker = false
}: {
  create: (name: string, color?: DayframePaletteKey, icon?: string) => Promise<CreateCategoryOutcome>;
  initialSecondSelectedId?: string;
  nativeDialog?: boolean;
  onSubmit?: (event: FormEvent) => void;
  onOuterKeyDown?: () => void;
  portal?: boolean;
  secondPicker?: boolean;
}) {
  const [categories, setCategories] = useState([workCategory]);
  const [firstSelectedId, setFirstSelectedId] = useState("");
  const [secondSelectedId, setSecondSelectedId] = useState(initialSecondSelectedId);
  const [firstOpen, setFirstOpen] = useState(false);
  const [secondOpen, setSecondOpen] = useState(false);

  async function createAndPublish(name: string, color?: DayframePaletteKey, icon?: string) {
    const outcome = await create(name, color, icon);
    if (outcome.ok) setCategories((current) => [...current, outcome.category]);
    return outcome;
  }

  const form = (
    <form onSubmit={onSubmit}>
      <label>Description<input aria-label="Description" /></label>
      <label>Tags<input aria-label="Tags" /></label>
      <label>Start<input aria-label="Start" defaultValue="2026-08-11T09:00" /></label>
      <label>Finish<input aria-label="Finish" defaultValue="2026-08-11T10:00" /></label>
      <div data-testid="first-picker">
        <CategoryPicker
          categories={categories}
          menuId="first-category-menu"
          onCreateCategory={createAndPublish}
          onOpenChange={setFirstOpen}
          onSelect={setFirstSelectedId}
          open={firstOpen}
          portal={portal}
          selectedId={firstSelectedId}
          variant="timer"
        />
      </div>
      <button type="button">After picker</button>
      {secondPicker ? (
        <div data-testid="second-picker">
          <CategoryPicker
            categories={categories}
            menuId="second-category-menu"
            onCreateCategory={createAndPublish}
            onOpenChange={setSecondOpen}
            onSelect={setSecondSelectedId}
            open={secondOpen}
            portal={portal}
            selectedId={secondSelectedId}
            variant="quick"
          />
        </div>
      ) : null}
    </form>
  );

  return nativeDialog ? (
    <dialog aria-label="Add Time" onKeyDown={onOuterKeyDown} open>{form}</dialog>
  ) : form;
}

describe("CategoryPicker block variant (UIA-202)", () => {
  afterEach(() => cleanup());

  function BlockHarness({ onSelect }: { onSelect: (id: string) => void }) {
    const [open, setOpen] = useState(false);
    return (
      <CategoryPicker
        categories={[workCategory, writingCategory]}
        menuId="block-menu"
        onCreateCategory={vi.fn()}
        onOpenChange={setOpen}
        onSelect={onSelect}
        open={open}
        portal
        selectedId={workCategory.id}
        variant="block"
      />
    );
  }

  it("opens the shared Activities list (owner, 14 Oct 2026): a search field, ↑/↓ highlight, Enter picks", async () => {
    const onSelect = vi.fn();
    render(<BlockHarness onSelect={onSelect} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Activity: Work" }), { key: "ArrowDown" });
    const menu = await screen.findByRole("listbox", { name: "Activities" }, { timeout: 3000 });
    expect(menu.closest(".df-flist")?.className).toContain("df-cmd-activity-panel");
    expect(screen.queryByText("Activity for this block")).toBeNull();
    const options = within(menu).getAllByRole("option");
    expect(options.map((option) => option.querySelector(".df-flist-label")?.textContent))
      .toEqual(["No activity", "Work", "Writing", "Create new activity"]);
    // The current activity carries the selection and a check; focus stays in the search field.
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    expect(options[1].querySelector(".df-flist-current")).not.toBeNull();
    const search = screen.getByRole("combobox", { name: "Search activities" });
    await waitFor(() => expect(document.activeElement).toBe(search));
    expect(search.getAttribute("aria-activedescendant")).toBe(options[1].id);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(search.getAttribute("aria-activedescendant")).toBe(options[2].id);
    fireEvent.keyDown(search, { key: "ArrowUp" });
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(search.getAttribute("aria-activedescendant")).toBe(options[0].id);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("");
    await waitFor(() => expect(screen.getByRole("button", { name: "Activity: Work" }).getAttribute("aria-expanded")).toBe("false"));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Activity: Work" })));
  });
});
