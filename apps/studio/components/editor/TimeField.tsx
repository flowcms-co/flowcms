"use client";

import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Radio, RadioGroup } from "@headlessui/react";
import { flushSync } from "react-dom";
import Icon from "@/components/ui/Icon";
import { cn } from "@/lib/cn";

/** `value` is 24-hour "HH:MM", empty while the typed text is not a time yet. */
export type Time = { value: string; text: string; pm: boolean };

const HOURS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const MINUTES = Array.from({ length: 12 }, (_, i) => i * 5);

const pad = (n: number) => String(n).padStart(2, "0");
const split = (value: string) => value.split(":").map(Number) as [number, number];
const to24 = (h12: number, pm: boolean) => (h12 % 12) + (pm ? 12 : 0);

export const timeOf = (value: string): Time => {
    const [h, m] = split(value);
    return { value, text: `${h % 12 || 12}:${pad(m)}`, pm: h >= 12 };
};

/** Reads "2:37", "237", "2.37 pm" or "14:37". `pm` decides an hour from 1 to 12 typed with no suffix. */
const typedTime = (text: string, pm: boolean): Time => {
    const [, hh, mm = "0", suffix] = /^\s*(\d{1,2})(?:[:.]?(\d{2}))?\s*(?:([ap])\.?(?:m\.?)?)?\s*$/i.exec(text) ?? [];
    const h = Number(hh);
    const m = Number(mm);
    const twelve = h >= 1 && h <= 12;
    if (hh === undefined || h > 23 || m > 59 || (suffix && !twelve)) return { value: "", text, pm };
    const half = suffix ? suffix.toLowerCase() === "p" : twelve ? pm : h >= 12;
    return { value: `${pad(twelve ? to24(h, half) : h)}:${pad(m)}`, text, pm: half };
};

const chip = cn(
    "flex h-9 cursor-pointer items-center justify-center rounded-lg text-caption-1 font-semibold transition-colors",
    "text-black hover:bg-lavender-mist data-[checked]:bg-primary data-[checked]:text-white",
    "dark:text-white dark:hover:bg-dark-3 dark:data-[checked]:bg-primary",
);

/**
 * The time, on a 12-hour clock: type it, or open the hour and minute grid. The grid
 * sits in the page flow, so nothing floats over the dialog or gets clipped.
 */
const TimeField = ({ time, onChange }: { time: Time; onChange: (time: Time) => void }) => {
    const id = useId();
    const [open, setOpen] = useState(false);
    const toggle = useRef<HTMLButtonElement>(null);

    // While the typed text is not a time yet, the pickers start from 12:00.
    const [hour, minute] = time.value ? split(time.value) : [to24(12, time.pm), 0];
    const pick = (h: number, m: number) => onChange(timeOf(`${pad(h)}:${pad(m)}`));
    const setHalf = (pm: boolean) =>
        time.value ? pick(to24(hour, pm), minute) : onChange(typedTime(time.text, pm));

    const onInputKey = (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.altKey && e.key === "ArrowDown") {
            e.preventDefault();
            return setOpen(true);
        }
        if (e.key === "Enter" && time.value) return onChange(timeOf(time.value));
        const dir = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
        if (!dir || !time.value) return;
        e.preventDefault();
        // The caret says which part moves: up to the colon is the hour, after it the minute.
        const input = e.currentTarget;
        const caret = input.selectionStart ?? 0;
        const colon = input.value.indexOf(":");
        // Rendered at once so the caret can go back: a new value would leave it at the end.
        flushSync(() => {
            if (colon >= 0 && caret <= colon) pick(to24((hour % 12) + dir + 12, hour >= 12), minute);
            else pick(hour, (minute + dir + 60) % 60);
        });
        input.setSelectionRange(caret, caret);
    };

    return (
        <div
            onKeyDown={(e) => {
                // Escape closes the grid only; preventDefault keeps the dialog open.
                if (e.key !== "Escape" || !open) return;
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
                toggle.current?.focus();
            }}
        >
            <label htmlFor={id} className="mb-2 block text-caption-1 text-black dark:text-white">
                Time
            </label>
            <div className="flex items-center gap-2">
                <div className="relative grow">
                    <input
                        id={id}
                        type="text"
                        inputMode="numeric"
                        autoComplete="off"
                        placeholder="h:mm"
                        maxLength={10}
                        value={time.text}
                        aria-invalid={!!time.text && !time.value}
                        onChange={(e) => onChange(typedTime(e.target.value, time.pm))}
                        onBlur={() => {
                            if (time.value) onChange(timeOf(time.value));
                        }}
                        onKeyDown={onInputKey}
                        className="flow-input h-10 !rounded-xl py-1 !pr-10 font-semibold tabular-nums max-sm:text-base"
                    />
                    <button
                        ref={toggle}
                        type="button"
                        aria-label="Choose time"
                        aria-expanded={open}
                        aria-controls={open ? `${id}-grid` : undefined}
                        onClick={() => setOpen((o) => !o)}
                        className="absolute right-1 top-1 flex h-8 w-8 items-center justify-center rounded-lg hover:bg-lavender-mist dark:hover:bg-dark-3"
                    >
                        <Icon className={cn("h-4 w-4", open ? "fill-primary dark:fill-lilac" : "fill-grey")} name="clock" />
                    </button>
                </div>
                <RadioGroup
                    aria-label="AM or PM"
                    value={time.pm}
                    onChange={setHalf}
                    className="grid h-10 w-24 shrink-0 grid-cols-2 gap-0.5 rounded-xl bg-lavender-mist p-0.5 dark:bg-dark-3"
                >
                    {[false, true].map((pm) => (
                        <Radio key={String(pm)} value={pm} className={cn(chip, "!rounded-[0.625rem] !text-grey data-[checked]:!text-white")}>
                            {pm ? "PM" : "AM"}
                        </Radio>
                    ))}
                </RadioGroup>
            </div>

            {open && (
                <div
                    id={`${id}-grid`}
                    role="group"
                    aria-label="Hour and minute"
                    className="mt-2 rounded-2xl border border-grey-light bg-white p-2 shadow-[0_0.75rem_2rem_rgba(26,26,46,0.10)] dark:border-grey-light/10 dark:bg-dark-1 dark:shadow-[0_0.75rem_2rem_rgba(0,0,0,0.45)]"
                >
                    <div aria-hidden className="mb-1 px-1 text-caption-2 font-semibold text-grey">
                        Hour
                    </div>
                    <RadioGroup
                        aria-label="Hour"
                        value={time.value ? hour % 12 || 12 : null}
                        onChange={(h: number | null) => pick(to24(h ?? 12, time.pm), minute)}
                        className="grid grid-cols-6 gap-1"
                    >
                        {HOURS.map((h) => (
                            <Radio key={h} value={h} className={chip}>
                                {h}
                            </Radio>
                        ))}
                    </RadioGroup>
                    <div aria-hidden className="mb-1 mt-2 border-t border-grey-light px-1 pt-2 text-caption-2 font-semibold text-grey dark:border-grey-light/10">
                        Minute
                    </div>
                    <RadioGroup
                        aria-label="Minute"
                        value={time.value ? minute : null}
                        onChange={(m: number | null) => pick(hour, m ?? 0)}
                        className="grid grid-cols-6 gap-1"
                    >
                        {MINUTES.map((m) => (
                            <Radio key={m} value={m} className={chip}>
                                {pad(m)}
                            </Radio>
                        ))}
                    </RadioGroup>
                </div>
            )}
        </div>
    );
};

export default TimeField;
