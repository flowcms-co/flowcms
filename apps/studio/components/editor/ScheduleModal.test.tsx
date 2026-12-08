import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import ScheduleModal from "./ScheduleModal";

// Only the clock is faked: the dialog's transitions need real timers.
beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 8, 13, 30));
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

const open = (value?: string, onClose = () => {}) => {
    const onSchedule = vi.fn();
    render(<ScheduleModal open value={value} onClose={onClose} onSchedule={onSchedule} />);
    return onSchedule;
};
const button = (name: string) => screen.getByRole("button", { name });
const field = () => screen.getByLabelText("Time") as HTMLInputElement;
const type = (v: string) => fireEvent.change(field(), { target: { value: v } });
const schedule = () => fireEvent.click(button("Schedule"));
const radio = (group: string, name: string) =>
    within(screen.getByRole("radiogroup", { name: group })).getByRole("radio", { name });
const checked = (group: string) =>
    within(screen.getByRole("radiogroup", { name: group }))
        .queryAllByRole("radio", { checked: true })
        .map((r) => r.textContent);
const clockButton = () => screen.getByRole("button", { name: "Choose time" });
const grid = () => screen.getByRole("group", { name: "Hour and minute" });
const gridOpen = () => clockButton().getAttribute("aria-expanded") === "true";
const key = (el: Element, k: string, init = {}) => fireEvent.keyDown(el, { key: k, ...init });

describe("schedule publish dialog", () => {
    it("opens on the next full hour and says which time zone it uses", () => {
        const onSchedule = open();
        expect(field().value).toBe("2:00");
        expect(checked("AM or PM")).toEqual(["PM"]);
        expect(screen.queryByRole("button", { name: "9:00 AM" })).toBeNull();
        expect(screen.getByText(/^Your time zone: /).textContent).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 2:00 PM", new Date(2026, 11, 8, 14, 0).toISOString());
    });

    it("takes any minute", () => {
        const onSchedule = open();
        type("14:37");
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 2:37 PM", new Date(2026, 11, 8, 14, 37).toISOString());
    });

    it("refuses a passed time today, and allows it on a later day", () => {
        const onSchedule = open();
        type("9:00 am");
        expect(screen.getByRole("alert").textContent).toContain("already passed");
        schedule();
        type("13:30"); // this very minute
        expect(screen.getByRole("alert").textContent).toContain("already passed");
        schedule();
        expect(onSchedule).not.toHaveBeenCalled();

        type("9:00 am");
        fireEvent.click(button("9"));
        expect(screen.queryByRole("alert")).toBeNull();
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 9, 9:00 AM", new Date(2026, 11, 9, 9, 0).toISOString());
    });

    it("checks again at the click, in case the time passed while the dialog was open", () => {
        const onSchedule = open();
        vi.setSystemTime(new Date(2026, 11, 8, 14, 1));
        schedule();
        expect(onSchedule).not.toHaveBeenCalled();
        expect(screen.getByRole("alert").textContent).toContain("already passed");
    });

    it("moves to tomorrow when the next full hour is past midnight", () => {
        vi.setSystemTime(new Date(2026, 11, 31, 23, 20));
        const onSchedule = open();
        expect(screen.getByText("January 2027")).toBeTruthy();
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Jan 1, 12:00 AM", new Date(2027, 0, 1, 0, 0).toISOString());
    });

    it("shows an already scheduled entry's real date and time", () => {
        const at = new Date(2027, 0, 12, 14, 37).toISOString();
        const onSchedule = open(at);
        expect(screen.getByText("January 2027")).toBeTruthy();
        expect(field().value).toBe("2:37");
        expect(checked("AM or PM")).toEqual(["PM"]);
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Jan 12, 2:37 PM", at);
    });

    it.each([
        ["14:37", "2:37", "PM"],
        ["1437", "2:37", "PM"],
        ["237", "2:37", "PM"],
        ["2:37 pm", "2:37", "PM"],
        ["2.37p", "2:37", "PM"],
        ["11:59 PM", "11:59", "PM"],
        ["12 am", "12:00", "AM"],
        ["00:05", "12:05", "AM"],
        ["12 pm", "12:00", "PM"],
        ["9:07a", "9:07", "AM"],
    ])("reads %s typed into the field as %s %s", (typed, shown, half) => {
        open();
        type(typed);
        fireEvent.blur(field());
        expect(field().value).toBe(shown);
        expect(checked("AM or PM")).toEqual([half]);
    });

    it.each(["25:00", "9:60", "13 pm", "2:3", "noon", ""])("does not schedule %j", (typed) => {
        const onSchedule = open();
        type("4:00");
        type(typed);
        expect(screen.getByRole("alert").textContent).toBe("Enter a time.");
        schedule();
        expect(onSchedule).not.toHaveBeenCalled();
    });

    it("switches between AM and PM", () => {
        const onSchedule = open();
        fireEvent.click(radio("AM or PM", "AM"));
        expect(field().value).toBe("2:00");
        expect(screen.getByRole("alert").textContent).toContain("already passed");
        fireEvent.click(radio("AM or PM", "PM"));
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 2:00 PM", new Date(2026, 11, 8, 14, 0).toISOString());
    });

    it("picks an hour and a minute from the grid", () => {
        const onSchedule = open();
        expect(checked("Hour")).toEqual(["2"]);
        fireEvent.click(radio("Hour", "5"));
        fireEvent.click(radio("Minute", "45"));
        expect(field().value).toBe("5:45");
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 5:45 PM", new Date(2026, 11, 8, 17, 45).toISOString());
    });

    it("swaps the calendar for the grid on a narrow screen, and back", () => {
        open();
        const calendar = () => screen.getByText("December 2026").closest(".row-start-1")!;
        expect(grid().className).toContain("max-sm:invisible");
        expect(calendar().className).not.toContain("max-sm:invisible");
        fireEvent.click(clockButton());
        expect(gridOpen()).toBe(true);
        expect(grid().className).not.toContain("max-sm:invisible");
        expect(calendar().className).toContain("max-sm:invisible");
        fireEvent.click(clockButton());
        expect(gridOpen()).toBe(false);
    });

    it("moves through the grid with the arrow keys", () => {
        open();
        fireEvent.click(radio("Hour", "4"));
        radio("Hour", "4").focus();
        key(radio("Hour", "4"), "ArrowRight");
        expect(checked("Hour")).toEqual(["5"]);
    });

    it("steps the hour or the minute with the arrow keys in the field", () => {
        open();
        type("2:59");
        field().setSelectionRange(4, 4);
        key(field(), "ArrowUp");
        expect(field().value).toBe("2:00");
        field().setSelectionRange(0, 0);
        key(field(), "ArrowDown");
        expect(field().value).toBe("1:00");
        key(field(), "ArrowDown"); // the caret stays on the hour
        expect(field().value).toBe("12:00");
        key(field(), "ArrowDown", { altKey: true });
        expect(gridOpen()).toBe(true);
    });

    it("closes only the grid on Escape, and the dialog on the next one", () => {
        const onClose = vi.fn();
        open(undefined, onClose);
        fireEvent.click(clockButton());
        radio("Hour", "5").focus();
        key(radio("Hour", "5"), "Escape");
        expect(gridOpen()).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(clockButton());
        key(clockButton(), "Escape");
        expect(onClose).toHaveBeenCalled();
    });

    it("closes the dialog on Escape when the grid sits beside the calendar", () => {
        const onClose = vi.fn();
        open(undefined, onClose);
        fireEvent.click(clockButton());
        clockButton().style.display = "none"; // what `sm:hidden` does on a wide screen
        key(radio("Hour", "5"), "Escape");
        expect(onClose).toHaveBeenCalled();
    });

    it("starts fresh each time it is opened", async () => {
        const view = (isOpen: boolean, value?: string) => <ScheduleModal open={isOpen} value={value} onClose={() => {}} onSchedule={() => {}} />;
        const { rerender } = render(view(true, new Date(2027, 0, 12, 14, 37).toISOString()));
        rerender(view(false));
        await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        rerender(view(true));
        expect(screen.getByText("December 2026")).toBeTruthy();
        expect(field().value).toBe("2:00");
    });
});
