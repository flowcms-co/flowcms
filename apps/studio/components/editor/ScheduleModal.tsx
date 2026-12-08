"use client";

import { Fragment, useEffect, useState } from "react";
import { Dialog, Transition } from "@headlessui/react";
import Icon from "@/components/ui/Icon";
import { cn } from "@/lib/cn";

const MONTHS = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
];
const WEEK = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
/** The quick picks, as 24-hour "HH:MM". Any other time goes in the custom input. */
const QUICK = [
    { label: "9:00 AM", value: "09:00" },
    { label: "12:00 PM", value: "12:00" },
    { label: "3:00 PM", value: "15:00" },
    { label: "6:00 PM", value: "18:00" },
];

type Ymd = { y: number; m: number; d: number };
type Time = { value: string; custom: boolean };

const ymd = (d: Date): Ymd => ({ y: d.getFullYear(), m: d.getMonth(), d: d.getDate() });
const pad = (n: number) => String(n).padStart(2, "0");
/** The moment a day and "HH:MM" mean in the browser's time zone; null while no time is entered. */
const momentOf = (day: Ymd, time: string): Date | null => {
    if (!time) return null;
    const [h, min] = time.split(":").map(Number);
    return new Date(day.y, day.m, day.d, h, min);
};
/** The clock at the moment of a click or a tick (render reads `now` from state instead). */
const clock = () => new Date().getTime();
const label12 = (d: Date) => `${d.getHours() % 12 || 12}:${pad(d.getMinutes())} ${d.getHours() < 12 ? "AM" : "PM"}`;
const zoneLabel = (at: Date) => {
    const name = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const short = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value;
    return short && short !== name ? `${name} (${short})` : name;
};

/** What the dialog opens on: the entry's scheduled time, else the next quick pick still ahead. */
const startFrom = (value: string | null | undefined): { day: Ymd; time: Time } => {
    const set = value ? new Date(value) : null;
    if (set && !Number.isNaN(set.getTime())) {
        const hm = `${pad(set.getHours())}:${pad(set.getMinutes())}`;
        return { day: ymd(set), time: { value: hm, custom: !QUICK.some((q) => q.value === hm) } };
    }
    const now = new Date();
    const next = QUICK.find((q) => momentOf(ymd(now), q.value)!.getTime() > now.getTime());
    if (next) return { day: ymd(now), time: { value: next.value, custom: false } };
    return { day: ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)), time: { value: QUICK[0].value, custom: false } };
};

type Props = {
    onClose: () => void;
    /** `when` is a display label ("Mon D, h:mm AM"); `iso` is the real timestamp. */
    onSchedule: (when: string, iso: string) => void;
    /** The time the entry is already scheduled for, when there is one. */
    value?: string | null;
};

const Picker = ({ onClose, onSchedule, value }: Props) => {
    const [start] = useState(() => startFrom(value));
    const [now, setNow] = useState(clock);
    const [cursor, setCursor] = useState({ y: start.day.y, m: start.day.m });
    const [selected, setSelected] = useState<Ymd>(start.day);
    const [time, setTime] = useState<Time>(start.time);

    // Time moves on while the dialog is open.
    useEffect(() => {
        const t = window.setInterval(() => setNow(clock()), 10_000);
        return () => window.clearInterval(t);
    }, []);

    const today = ymd(new Date(now));
    const at = momentOf(selected, time.value);
    const passed = (hm: string) => momentOf(selected, hm)!.getTime() <= now;
    const problem = !at ? "Enter a time." : at.getTime() <= now ? "That time has already passed. Pick a later date or time." : null;

    const leading = (new Date(cursor.y, cursor.m, 1).getDay() + 6) % 7;
    const daysInMonth = new Date(cursor.y, cursor.m + 1, 0).getDate();
    const cells: (number | null)[] = [
        ...Array(leading).fill(null),
        ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
    ];

    const todayMid = new Date(today.y, today.m, today.d).getTime();
    const isPast = (d: number) =>
        new Date(cursor.y, cursor.m, d).getTime() < todayMid;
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
        onSchedule(`${MONTHS[selected.m].slice(0, 3)} ${selected.d}, ${label12(at)}`, at.toISOString());
    };

    return (
        <>
            <div className="flex items-start justify-between mb-5">
                <div className="flex items-center gap-3">
                    <span className="flex items-center justify-center w-10 h-10 rounded-[0.75rem] bg-lavender-mist dark:bg-dark-3">
                        <Icon className="w-5 h-5 fill-primary" name="calendar" />
                    </span>
                    <div>
                        <Dialog.Title className="text-h5 text-black dark:text-white">
                            Schedule publish
                        </Dialog.Title>
                        <p className="text-caption-2 text-grey">
                            Pick a date &amp; time to go live
                        </p>
                    </div>
                </div>
                <button
                    type="button"
                    onClick={onClose}
                    aria-label="Close"
                    className="btn-circle w-9 h-9 dark:bg-dark-3"
                >
                    <Icon className="w-4 h-4 fill-grey" name="close" />
                </button>
            </div>

            {/* Month header */}
            <div className="flex items-center justify-between mb-3">
                <span className="text-title text-black dark:text-white">
                    {MONTHS[cursor.m]} {cursor.y}
                </span>
                <div className="flex items-center gap-1.5">
                    <button
                        type="button"
                        aria-label="Previous month"
                        onClick={() => step(-1)}
                        className="btn-circle w-8 h-8 dark:bg-dark-3"
                    >
                        <Icon className="w-4 h-4 fill-black dark:fill-white" name="arrow-left" />
                    </button>
                    <button
                        type="button"
                        aria-label="Next month"
                        onClick={() => step(1)}
                        className="btn-circle w-8 h-8 dark:bg-dark-3"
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
            <div className="grid grid-cols-7 gap-1">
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
                                "relative flex items-center justify-center h-9 rounded-[0.625rem] text-body-sm transition-colors",
                                isSel(d)
                                    ? "bg-primary font-bold text-white"
                                    : isPast(d)
                                      ? "text-grey-light cursor-not-allowed dark:text-grey-light/20"
                                      : "text-black hover:bg-lavender-mist dark:text-white dark:hover:bg-dark-3",
                            )}
                        >
                            {d}
                            {isToday(d) && !isSel(d) && (
                                <span className="absolute bottom-1 w-1 h-1 rounded-full bg-primary" />
                            )}
                        </button>
                    ),
                )}
            </div>

            {/* Time picker */}
            <div className="mt-5">
                <div className="mb-2 text-caption-1 text-black dark:text-white">
                    Time
                </div>
                <div className="grid grid-cols-4 gap-2">
                    {QUICK.map((q) => {
                        const on = !time.custom && time.value === q.value;
                        return (
                            <button
                                key={q.value}
                                type="button"
                                aria-pressed={on}
                                onClick={() => setTime({ value: q.value, custom: false })}
                                className={cn(
                                    "h-9 rounded-xl text-caption-1 font-semibold transition-colors",
                                    on ? "bg-primary text-white" : "bg-lavender-mist text-grey hover:text-primary dark:bg-dark-3",
                                    !on && passed(q.value) && "opacity-50",
                                )}
                            >
                                {q.label}
                            </button>
                        );
                    })}
                </div>
                <label className="mt-2 flex items-center justify-between gap-3">
                    <span className="text-caption-1 text-grey">Custom time</span>
                    <input
                        type="time"
                        value={time.custom ? time.value : ""}
                        onChange={(e) => setTime({ value: e.target.value, custom: true })}
                        // A half-typed time fires no change event, so let go of the quick pick at the first key.
                        onKeyDown={(e) => {
                            if (!time.custom && /^(\d|ArrowUp|ArrowDown)$/.test(e.key)) setTime({ value: "", custom: true });
                        }}
                        className={cn("flow-input h-9 !w-36 py-1 dark:[color-scheme:dark]", time.custom && "!border-primary ring-1 ring-primary")}
                    />
                </label>
                <p className="mt-2 text-caption-2 text-grey">Your time zone: {zoneLabel(at ?? new Date(now))}</p>
                {problem && (
                    <p role="alert" className="mt-1 text-caption-1 text-error">
                        {problem}
                    </p>
                )}
            </div>

            <div className="mt-6 flex gap-3">
                <button
                    type="button"
                    onClick={onClose}
                    className="btn-secondary grow"
                >
                    Cancel
                </button>
                <button
                    type="button"
                    onClick={confirm}
                    disabled={!!problem}
                    className="btn-primary grow gap-2 disabled:opacity-45"
                >
                    <Icon className="w-4 h-4 fill-white" name="calendar" />
                    Schedule
                </button>
            </div>
        </>
    );
};

/**
 * Schedule-publish modal: a month calendar, four quick times and a custom time, all in the
 * browser's time zone. A time that has passed cannot be scheduled.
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

                <div className="fixed inset-0 overflow-y-auto">
                    <div className="flex min-h-full items-center justify-center p-4">
                        <Transition.Child
                            as={Fragment}
                            enter="ease-out duration-200"
                            enterFrom="opacity-0 scale-95 translate-y-2"
                            enterTo="opacity-100 scale-100 translate-y-0"
                            leave="ease-in duration-150"
                            leaveFrom="opacity-100 scale-100"
                            leaveTo="opacity-0 scale-95"
                        >
                            <Dialog.Panel className="w-full max-w-sm rounded-3xl bg-white p-6 shadow-[0_1.25rem_3rem_rgba(26,26,46,0.18)] dark:bg-dark-1">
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
