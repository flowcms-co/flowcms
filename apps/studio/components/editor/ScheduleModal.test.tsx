import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import ScheduleModal from "./ScheduleModal";
import { TimeZoneContext } from "@/components/providers/TimeZoneProvider";

const NY = "America/New_York";

// Only the clock is faked: the dialog's transitions need real timers.
beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 8, 18, 30))); // 1:30 PM in New York
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

const open = (value?: string, onClose = () => {}) => {
    const onSchedule = vi.fn();
    render(<TimeZoneContext.Provider value={NY}><ScheduleModal open value={value} onClose={onClose} onSchedule={onSchedule} /></TimeZoneContext.Provider>);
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
        expect(screen.getByText(/^Workspace time: /).textContent).toBe("Workspace time: America/New_York (EST)");
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 2:00 PM", new Date(Date.UTC(2026, 11, 8, 19, 0)).toISOString());
    });

    it("takes any minute", () => {
        const onSchedule = open();
        type("14:37");
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 2:37 PM", new Date(Date.UTC(2026, 11, 8, 19, 37)).toISOString());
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
        expect(onSchedule).toHaveBeenCalledWith("Dec 9, 9:00 AM", new Date(Date.UTC(2026, 11, 9, 14, 0)).toISOString());
    });

    it("checks again at the click, in case the time passed while the dialog was open", () => {
        const onSchedule = open();
        vi.setSystemTime(new Date(Date.UTC(2026, 11, 8, 19, 1)));
        schedule();
        expect(onSchedule).not.toHaveBeenCalled();
        expect(screen.getByRole("alert").textContent).toContain("already passed");
    });

    it("moves to tomorrow when the next full hour is past midnight", () => {
        vi.setSystemTime(new Date(Date.UTC(2027, 0, 1, 4, 20))); // 11:20 PM on Dec 31 in New York
        const onSchedule = open();
        expect(screen.getByText("January 2027")).toBeTruthy();
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Jan 1, 12:00 AM", new Date(Date.UTC(2027, 0, 1, 5, 0)).toISOString());
    });

    it("shows an already scheduled entry's real date and time", () => {
        const at = new Date(Date.UTC(2027, 0, 12, 19, 37)).toISOString();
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
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 2:00 PM", new Date(Date.UTC(2026, 11, 8, 19, 0)).toISOString());
    });

    it("picks an hour and a minute from the grid", () => {
        const onSchedule = open();
        expect(checked("Hour")).toEqual(["2"]);
        fireEvent.click(radio("Hour", "5"));
        fireEvent.click(radio("Minute", "45"));
        expect(field().value).toBe("5:45");
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 5:45 PM", new Date(Date.UTC(2026, 11, 8, 22, 45)).toISOString());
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
        const view = (isOpen: boolean, value?: string) => <TimeZoneContext.Provider value={NY}><ScheduleModal open={isOpen} value={value} onClose={() => {}} onSchedule={() => {}} /></TimeZoneContext.Provider>;
        const { rerender } = render(view(true, new Date(Date.UTC(2027, 0, 12, 19, 37)).toISOString()));
        rerender(view(false));
        await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        rerender(view(true));
        expect(screen.getByText("December 2026")).toBeTruthy();
        expect(field().value).toBe("2:00");
    });

    describe("workspace time zone, not the browser's", () => {
        const browserTz = process.env.TZ;
        beforeEach(() => {
            process.env.TZ = "Asia/Kolkata";
        });
        afterEach(() => {
            if (browserTz === undefined) delete process.env.TZ;
            else process.env.TZ = browserTz;
        });

        it("9:00 AM Eastern in winter is 14:00Z even with the browser in India", () => {
            const onSchedule = open();
            fireEvent.click(button("9"));
            type("9:00 am");
            schedule();
            expect(onSchedule).toHaveBeenCalledWith("Dec 9, 9:00 AM", "2026-12-09T14:00:00.000Z");
        });

        it("opens an already scheduled time as the Eastern clock reads, not India's", () => {
            const onSchedule = open("2027-01-12T19:37:00.000Z"); // 2:37 PM Eastern, 1:07 AM next day in India
            expect(screen.getByText("January 2027")).toBeTruthy();
            expect(field().value).toBe("2:37");
            schedule();
            expect(onSchedule).toHaveBeenCalledWith("Jan 12, 2:37 PM", "2027-01-12T19:37:00.000Z");
        });

        it("keeps Eastern today and the past-day lock when India is already on the next day", () => {
            vi.setSystemTime(new Date("2026-12-08T23:30:00Z")); // 6:30 PM Dec 8 Eastern, 5:00 AM Dec 9 India
            open();
            expect(button("8").hasAttribute("disabled")).toBe(false);
            expect(button("7").hasAttribute("disabled")).toBe(true);
        });

        it("summer time: 9:00 AM Eastern is 13:00Z", () => {
            vi.setSystemTime(new Date("2026-07-01T12:00:00Z"));
            const onSchedule = open();
            fireEvent.click(button("2"));
            type("9:00 am");
            schedule();
            expect(onSchedule).toHaveBeenCalledWith("Jul 2, 9:00 AM", "2026-07-02T13:00:00.000Z");
        });

        it("spring forward: 2:30 AM on 2026-03-08 does not exist, so it runs at 3:30 AM EDT and says so", () => {
            vi.setSystemTime(new Date("2026-03-01T12:00:00Z"));
            const onSchedule = open();
            fireEvent.click(button("8"));
            type("2:30 am");
            expect(screen.getByText(/Clocks skip that time/).textContent).toContain("3:30 AM");
            schedule();
            expect(onSchedule).toHaveBeenCalledWith("Mar 8, 3:30 AM", "2026-03-08T07:30:00.000Z");
        });

        it("fall back: the repeated 1:30 AM on 2026-11-01 is the first one (EDT)", () => {
            vi.setSystemTime(new Date("2026-10-25T12:00:00Z"));
            const onSchedule = open();
            fireEvent.click(button("Next month"));
            fireEvent.click(button("1"));
            type("1:30 am");
            expect(screen.getByText(/happens twice/)).toBeTruthy();
            schedule();
            expect(onSchedule).toHaveBeenCalledWith("Nov 1, 1:30 AM", "2026-11-01T05:30:00.000Z");
        });
    });
});
