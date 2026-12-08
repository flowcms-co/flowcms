"use client";

import { useId, useRef, type KeyboardEvent } from "react";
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
    "flex h-9 short:h-8 tiny:h-7 cursor-pointer items-center justify-center rounded-lg text-caption-1 font-semibold transition-colors",
    "text-black hover:bg-lavender-mist data-[checked]:bg-primary data-[checked]:text-white",
    "dark:text-white dark:hover:bg-dark-3 dark:data-[checked]:bg-primary",
);

type Props = {
    time: Time;
    onChange: (time: Time) => void;
    /** Narrow screens only: the hour and minute grid is showing in place of the calendar. */
    open: boolean;
    onOpenChange: (open: boolean) => void;
};

/**
 * The time, on a 12-hour clock: type it, or pick the hour and minute. Renders two cells of
 * the dialog's grid. From `sm` up both sit beside the calendar; below that the hour and
 * minute grid takes the calendar's place, so the dialog never grows.
 */
const TimeField = ({ time, onChange, open, onOpenChange }: Props) => {
    const id = useId();
    const toggle = useRef<HTMLButtonElement>(null);

    // While the typed text is not a time yet, the pickers start from 12:00.
    const [hour, minute] = time.value ? split(time.value) : [to24(12, time.pm), 0];
    const pick = (h: number, m: number) => onChange(timeOf(`${pad(h)}:${pad(m)}`));
    const setHalf = (pm: boolean) =>
        time.value ? pick(to24(hour, pm), minute) : onChange(typedTime(time.text, pm));

    const onInputKey = (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.altKey && e.key === "ArrowDown") {
            e.preventDefault();
            return onOpenChange(true);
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

    // Escape goes back to the calendar; preventDefault keeps the dialog open. From `sm` up
    // the button is hidden and nothing is swapped, so Escape closes the dialog as usual.
    const onEscape = (e: KeyboardEvent) => {
        if (e.key !== "Escape" || !open || !toggle.current || getComputedStyle(toggle.current).display === "none") return;
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
        toggle.current.focus();
    };

    return (
        <>
            <div
                onKeyDown={onEscape}
                className="mt-3 flex items-center gap-2 short:mt-2 sm:col-start-2 sm:row-start-1 sm:mt-0 sm:flex-wrap sm:content-start"
            >
                <label htmlFor={id} className="text-caption-1 text-black dark:text-white sm:w-full">
                    Time
                </label>
                <div className="relative min-w-0 grow">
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
                        className="flow-input h-10 tiny:h-9 !rounded-xl py-1 !pr-10 sm:!pr-3.5 font-semibold tabular-nums max-sm:text-base"
                    />
                    <button
                        ref={toggle}
                        type="button"
                        aria-label="Choose time"
                        aria-expanded={open}
                        aria-controls={`${id}-grid`}
                        onClick={() => onOpenChange(!open)}
                        className="absolute right-1 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg hover:bg-lavender-mist dark:hover:bg-dark-3 sm:hidden"
                    >
                        {/* Shows what a tap brings: the clock grid, or the calendar back. */}
                        <Icon className={cn("h-4 w-4", open ? "fill-primary dark:fill-lilac" : "fill-grey")} name={open ? "calendar" : "clock"} />
                    </button>
                </div>
                <RadioGroup
                    aria-label="AM or PM"
                    value={time.pm}
                    onChange={setHalf}
                    className="grid h-10 tiny:h-9 w-24 shrink-0 grid-cols-2 gap-0.5 rounded-xl bg-lavender-mist p-0.5 dark:bg-dark-3"
                >
                    {[false, true].map((pm) => (
                        <Radio key={String(pm)} value={pm} className={cn(chip, "!h-full !rounded-[0.625rem] !text-grey data-[checked]:!text-white")}>
                            {pm ? "PM" : "AM"}
                        </Radio>
                    ))}
                </RadioGroup>
            </div>

            <div
                id={`${id}-grid`}
                role="group"
                aria-label="Hour and minute"
                onKeyDown={onEscape}
                className={cn(
                    "col-start-1 row-start-1 flex flex-col justify-center sm:col-start-2 sm:row-start-2 sm:mt-2 sm:justify-start",
                    !open && "max-sm:invisible",
                )}
            >
                <div aria-hidden className="mb-1 px-1 text-caption-2 font-semibold text-grey">
                    Hour
                </div>
                <RadioGroup
                    aria-label="Hour"
                    value={time.value ? hour % 12 || 12 : null}
                    onChange={(h: number | null) => pick(to24(h ?? 12, time.pm), minute)}
                    className="grid grid-cols-6 gap-1 tiny:gap-0.5"
                >
                    {HOURS.map((h) => (
                        <Radio key={h} value={h} className={chip}>
                            {h}
                        </Radio>
                    ))}
                </RadioGroup>
                <div aria-hidden className="mb-1 mt-2 border-t border-grey-light px-1 pt-2 tiny:mt-1 tiny:pt-1 text-caption-2 font-semibold text-grey dark:border-grey-light/10">
                    Minute
                </div>
                <RadioGroup
                    aria-label="Minute"
                    value={time.value ? minute : null}
                    onChange={(m: number | null) => pick(hour, m ?? 0)}
                    className="grid grid-cols-6 gap-1 tiny:gap-0.5"
                >
                    {MINUTES.map((m) => (
                        <Radio key={m} value={m} className={chip}>
                            {pad(m)}
                        </Radio>
                    ))}
                </RadioGroup>
            </div>
        </>
    );
};

export default TimeField;
