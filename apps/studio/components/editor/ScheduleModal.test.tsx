import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

const open = (value?: string) => {
    const onSchedule = vi.fn();
    render(<ScheduleModal open value={value} onClose={() => {}} onSchedule={onSchedule} />);
    return onSchedule;
};
const quick = (name: string) => screen.getByRole("button", { name });
const pressed = (name: string) => quick(name).getAttribute("aria-pressed") === "true";
const anyPressed = () => ["9:00 AM", "12:00 PM", "3:00 PM", "6:00 PM"].filter(pressed);
const custom = () => screen.getByLabelText("Custom time") as HTMLInputElement;
const type = (v: string) => fireEvent.change(custom(), { target: { value: v } });
const schedule = () => fireEvent.click(quick("Schedule"));

describe("schedule publish dialog", () => {
    it("opens on the next quick pick still ahead today and says which time zone it uses", () => {
        const onSchedule = open();
        expect(anyPressed()).toEqual(["3:00 PM"]);
        expect(screen.getByText(/^Your time zone: /).textContent).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 3:00 PM", new Date(2026, 11, 8, 15, 0).toISOString());
    });

    it("takes any minute, and a custom time and a quick pick are never both selected", () => {
        const onSchedule = open();
        type("14:37");
        expect(anyPressed()).toEqual([]);
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 8, 2:37 PM", new Date(2026, 11, 8, 14, 37).toISOString());

        type("18:00");
        expect(anyPressed()).toEqual([]);
        fireEvent.click(quick("6:00 PM"));
        expect(anyPressed()).toEqual(["6:00 PM"]);
        expect(custom().value).toBe("");

        fireEvent.keyDown(custom(), { key: "1" });
        expect(anyPressed()).toEqual([]);
        expect(screen.getByRole("alert").textContent).toBe("Enter a time.");
    });

    it("refuses a passed quick pick or custom time today, and allows it on a later day", () => {
        const onSchedule = open();
        fireEvent.click(quick("9:00 AM"));
        expect(screen.getByRole("alert").textContent).toContain("already passed");
        schedule();
        type("13:30"); // this very minute
        expect(screen.getByRole("alert").textContent).toContain("already passed");
        schedule();
        expect(onSchedule).not.toHaveBeenCalled();

        fireEvent.click(quick("9:00 AM"));
        fireEvent.click(quick("9"));
        expect(screen.queryByRole("alert")).toBeNull();
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 9, 9:00 AM", new Date(2026, 11, 9, 9, 0).toISOString());
    });

    it("checks again at the click, in case the time passed while the dialog was open", () => {
        const onSchedule = open();
        vi.setSystemTime(new Date(2026, 11, 8, 15, 1));
        schedule();
        expect(onSchedule).not.toHaveBeenCalled();
        expect(screen.getByRole("alert").textContent).toContain("already passed");
    });

    it("moves to tomorrow once every quick pick has passed", () => {
        vi.setSystemTime(new Date(2026, 11, 8, 20, 0));
        const onSchedule = open();
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Dec 9, 9:00 AM", new Date(2026, 11, 9, 9, 0).toISOString());
    });

    it("shows an already scheduled entry's real date and time", () => {
        const at = new Date(2027, 0, 12, 14, 37).toISOString();
        const onSchedule = open(at);
        expect(screen.getByText("January 2027")).toBeTruthy();
        expect(custom().value).toBe("14:37");
        expect(anyPressed()).toEqual([]);
        schedule();
        expect(onSchedule).toHaveBeenCalledWith("Jan 12, 2:37 PM", at);
        cleanup();

        open(new Date(2027, 0, 12, 15, 0).toISOString());
        expect(anyPressed()).toEqual(["3:00 PM"]);
        expect(custom().value).toBe("");
    });

    it("starts fresh each time it is opened", async () => {
        const view = (isOpen: boolean, value?: string) => <ScheduleModal open={isOpen} value={value} onClose={() => {}} onSchedule={() => {}} />;
        const { rerender } = render(view(true, new Date(2027, 0, 12, 14, 37).toISOString()));
        rerender(view(false));
        await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        rerender(view(true));
        expect(screen.getByText("December 2026")).toBeTruthy();
        expect(custom().value).toBe("");
    });
});
