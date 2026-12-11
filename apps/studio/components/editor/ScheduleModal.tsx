"use client";

import { Fragment, useEffect, useState } from "react";
import { Dialog, Transition } from "@headlessui/react";
import Icon from "@/components/ui/Icon";
import TimeField, { timeOf, type Time } from "@/components/editor/TimeField";
import { cn } from "@/lib/cn";
import { useTimeZone } from "@/components/providers/TimeZoneProvider";
import { zonedToUtc, zonedWall, zonedWallStatus, zoneLabel } from "@flowcms/shared/time";

const MONTHS = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
];
const WEEK = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
type Ymd = { y: number; m: number; d: number };

/** The calendar day (month 0-11) an instant falls on in the workspace zone. */
const ymd = (at: Date, tz: string): Ymd => {
    const w = zonedWall(at, tz);
    return { y: w.y, m: w.m - 1, d: w.d };
};
const pad = (n: number) => String(n).padStart(2, "0");
/** The instant a day and "HH:MM" mean in the workspace zone; null while no time is entered. */
const momentOf = (day: Ymd, time: string, tz: string): Date | null => {
    if (!time) return null;
    const [h, min] = time.split(":").map(Number);
    return zonedToUtc({ y: day.y, m: day.m + 1, d: day.d, h, min }, tz);
};
/** The clock at the moment of a click or a tick (render reads `now` from state instead). */
const clock = () => new Date().getTime();
/** "2:37 PM" as the clock on the wall of the workspace zone reads. */
const label12 = (at: Date, tz: string) => {
    const w = zonedWall(at, tz);
    return `${w.h % 12 || 12}:${pad(w.min)} ${w.h < 12 ? "AM" : "PM"}`;
};

/** What the dialog opens on: the entry's scheduled time, else the next full hour. */
const startFrom = (value: string | null | undefined, tz: string): { day: Ymd; time: Time } => {
    let at = value ? new Date(value) : null;
    if (!at || Number.isNaN(at.getTime())) {
        const w = zonedWall(new Date(), tz);
        at = zonedToUtc({ ...w, h: w.h + 1, min: 0 }, tz);
    }
    const w = zonedWall(at, tz);
    return { day: ymd(at, tz), time: timeOf(`${pad(w.h)}:${pad(w.min)}`) };
};

type Props = {
    onClose: () => void;
    /** `when` is a display label ("Mon D, h:mm AM"); `iso` is the real timestamp. */
    onSchedule: (when: string, iso: string) => void;
    /** The time the entry is already scheduled for, when there is one. */
    value?: string | null;
};

const Picker = ({ onClose, onSchedule, value }: Props) => {
    const tz = useTimeZone();
    const [start] = useState(() => startFrom(value, tz));
    const [now, setNow] = useState(clock);
    const [cursor, setCursor] = useState({ y: start.day.y, m: start.day.m });
    const [selected, setSelected] = useState<Ymd>(start.day);
    const [time, setTime] = useState<Time>(start.time);
    // Narrow screens swap the calendar for the hour and minute grid.
    const [picking, setPicking] = useState(false);

    // Time moves on while the dialog is open.
    useEffect(() => {
        const t = window.setInterval(() => setNow(clock()), 10_000);
        return () => window.clearInterval(t);
    }, []);

    const today = ymd(new Date(now), tz);
    const at = momentOf(selected, time.value, tz);
    const wallStatus = time.value ? zonedWallStatus({ y: selected.y, m: selected.m + 1, d: selected.d, h: Number(time.value.split(":")[0]), min: Number(time.value.split(":")[1]) }, tz) : "ok";
    const problem = !at ? "Enter a time." : at.getTime() <= now ? "That time has already passed. Pick a later date or time." : null;

    // Plain calendar arithmetic (UTC dates, no zone involved).
    const leading = (new Date(Date.UTC(cursor.y, cursor.m, 1)).getUTCDay() + 6) % 7;
    const daysInMonth = new Date(Date.UTC(cursor.y, cursor.m + 1, 0)).getUTCDate();
    const cells: (number | null)[] = [
        ...Array(leading).fill(null),
        ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
    ];

    const todayMid = Date.UTC(today.y, today.m, today.d);
    const isPast = (d: number) => Date.UTC(cursor.y, cursor.m, d) < todayMid;
    const isToday = (d: number) =>
        cursor.y === today.y && cursor.m === today.m && d === today.d;
    const isSel = (d: number) =>
        selected.y === cursor.y && selected.m === cursor.m && selected.d === d;

    const step = (dir: -1 | 1) =>
        setCursor((c) => {
            const m = c.m + dir;
            if (m < 0) return { y: c.y - 1, m: 11 };
            if (m > 11) return { y: c.y + 1, m: 0 };
            return { y: c.y, m };
        });

    const confirm = () => {
        // Checked again here: the minute may have gone by since the last tick.
        if (!at || at.getTime() <= clock()) return setNow(clock());
        // The label is the day and time the zone's wall clock shows (a skipped time lands an hour later).
        const shown = ymd(at, tz);
        onSchedule(`${MONTHS[shown.m].slice(0, 3)} ${shown.d}, ${label12(at, tz)}`, at.toISOString());
    };

    return (
        <>
            <div className="mb-4 flex shrink-0 items-start justify-between short:mb-3 tiny:mb-2">
                <div className="flex items-center gap-3">
                    <span className="flex items-center justify-center w-10 h-10 tiny:h-8 tiny:w-8 rounded-[0.75rem] bg-lavender-mist dark:bg-dark-3">
                        <Icon className="w-5 h-5 fill-primary" name="calendar" />
                    </span>
                    <div>
                        <Dialog.Title className="text-h5 text-black dark:text-white">
                            Schedule publish
                        </Dialog.Title>
                        <p className="text-caption-2 text-grey tiny:hidden">
                            Pick a date &amp; time to go live
                        </p>
                    </div>
                </div>
                <button
                    type="button"
                    onClick={onClose}
                    aria-label="Close"
                    className="btn-circle w-9 h-9 tiny:h-8 tiny:w-8 dark:bg-dark-3"
                >
                    <Icon className="w-4 h-4 fill-grey" name="close" />
                </button>
            </div>

            {/* Only this part scrolls, and only on screens too small for everything else. */}
            <div className="-m-1 min-h-0 overflow-y-auto p-1">
                <div className="grid grid-cols-1 sm:grid-cols-2 sm:grid-rows-[auto_1fr] sm:gap-x-6">
                    <div className={cn("col-start-1 row-start-1 sm:row-span-2", picking && "max-sm:invisible")}>
                        {/* Month header */}
                        <div className="flex items-center justify-between mb-3 short:mb-1">
                            <span className="text-title text-black dark:text-white">
                                {MONTHS[cursor.m]} {cursor.y}
                            </span>
                            <div className="flex items-center gap-1.5">
                                <button
                                    type="button"
                                    aria-label="Previous month"
                                    onClick={() => step(-1)}
                                    className="btn-circle w-8 h-8 tiny:h-7 tiny:w-7 dark:bg-dark-3"
                                >
                                    <Icon className="w-4 h-4 fill-black dark:fill-white" name="arrow-left" />
                                </button>
                                <button
                                    type="button"
                                    aria-label="Next month"
                                    onClick={() => step(1)}
                                    className="btn-circle w-8 h-8 tiny:h-7 tiny:w-7 dark:bg-dark-3"
                                >
                                    <Icon className="w-4 h-4 fill-black dark:fill-white" name="arrow-right" />
                                </button>
                            </div>
                        </div>

                        {/* Weekday row */}
                        <div className="grid grid-cols-7 mb-1">
                            {WEEK.map((w) => (
                                <span
                                    key={w}
                                    className="text-center text-caption-2 font-semibold text-grey"
                                >
                                    {w}
                                </span>
                            ))}
                        </div>

                        {/* Day grid */}
                        <div className="grid grid-cols-7 gap-1 tiny:gap-0.5">
                            {cells.map((d, i) =>
                                d === null ? (
                                    <span key={`b${i}`} />
                                ) : (
                                    <button
                                        key={d}
                                        type="button"
                                        disabled={isPast(d)}
                                        onClick={() =>
                                            setSelected({ y: cursor.y, m: cursor.m, d })
                                        }
                                        className={cn(
                                            "relative flex items-center justify-center h-9 short:h-8 tiny:h-[1.625rem] rounded-[0.625rem] text-body-sm transition-colors",
                                            isSel(d)
                                                ? "bg-primary font-bold text-white"
                                                : isPast(d)
                                                  ? "text-grey-light cursor-not-allowed dark:text-grey-light/20"
                                                  : "text-black hover:bg-lavender-mist dark:text-white dark:hover:bg-dark-3",
                                        )}
                                    >
                                        {d}
                                        {isToday(d) && !isSel(d) && (
                                            <span className="absolute bottom-1 tiny:bottom-0.5 w-1 h-1 rounded-full bg-primary" />
                                        )}
                                    </button>
                                ),
                            )}
                        </div>
                    </div>
                    <TimeField time={time} onChange={setTime} open={picking} onOpenChange={setPicking} />
                </div>
            </div>

            <div className="mt-4 flex shrink-0 flex-col gap-2 short:mt-3 tiny:mt-2 sm:flex-row sm:items-center sm:gap-4">
                <div className="min-w-0 grow">
                    <p className="text-caption-2 text-grey">Workspace time: {zoneLabel(at ?? new Date(now), tz)}</p>
                    {!problem && at && wallStatus !== "ok" && (
                        <p className="text-caption-2 text-grey">
                            {wallStatus === "skipped" ? `Clocks skip that time on this day, so it will go live at ${label12(at, tz)}.` : "That time happens twice on this day (clocks go back). The first one is used."}
                        </p>
                    )}
                    {problem && (
                        <p role="alert" className="text-caption-1 text-error">
                            {problem}
                        </p>
                    )}
                </div>
                <div className="flex shrink-0 gap-3">
                    <button
                        type="button"
                        onClick={onClose}
                        className="btn-secondary grow tiny:h-9"
                    >
                        Cancel
                    </button>
                    <button
                        type="button"
                        onClick={confirm}
                        disabled={!!problem}
                        className="btn-primary grow gap-2 tiny:h-9 disabled:opacity-45"
                    >
                        <Icon className="w-4 h-4 fill-white" name="calendar" />
                        Schedule
                    </button>
                </div>
            </div>
        </>
    );
};

/**
 * Schedule-publish modal: a month calendar and a time picker, both in the workspace time
 * zone (Settings > System), whatever zone the browser is in. The chosen moment is sent as a UTC instant. It always fits the viewport: side by side from `sm` up, one swapped column below.
 * A time that has passed cannot be scheduled.
 */
const ScheduleModal = ({ open, onClose, onSchedule, value }: Props & { open: boolean }) => {
    return (
        <Transition appear show={open} as={Fragment}>
            <Dialog as="div" className="relative z-50" onClose={onClose}>
                <Transition.Child
                    as={Fragment}
                    enter="ease-out duration-200"
                    enterFrom="opacity-0"
                    enterTo="opacity-100"
                    leave="ease-in duration-150"
                    leaveFrom="opacity-100"
                    leaveTo="opacity-0"
                >
                    <div className="fixed inset-0 bg-ink/40 backdrop-blur-sm" />
                </Transition.Child>

                <div className="fixed inset-0">
                    <div className="flex h-dvh items-center justify-center p-2 sm:p-4 tiny:py-1">
                        <Transition.Child
                            as={Fragment}
                            enter="ease-out duration-200"
                            enterFrom="opacity-0 scale-95 translate-y-2"
                            enterTo="opacity-100 scale-100 translate-y-0"
                            leave="ease-in duration-150"
                            leaveFrom="opacity-100 scale-100"
                            leaveTo="opacity-0 scale-95"
                        >
                            <Dialog.Panel className="flex max-h-full w-full max-w-sm flex-col rounded-3xl bg-white p-6 short:p-4 tiny:p-3 sm:max-w-2xl shadow-[0_1.25rem_3rem_rgba(26,26,46,0.18)] dark:bg-dark-1">
                                <Picker onClose={onClose} onSchedule={onSchedule} value={value} />
                            </Dialog.Panel>
                        </Transition.Child>
                    </div>
                </div>
            </Dialog>
        </Transition>
    );
};

export default ScheduleModal;
