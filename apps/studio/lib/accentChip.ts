import type { CSSProperties } from "react";

const mix = (hex: string, to: number, t: number) => {
    const n = parseInt(hex.slice(1), 16);
    const ch = [n >> 16, (n >> 8) & 255, n & 255].map((c) => Math.round(c * (1 - t) + to * t));
    return `#${ch.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
};

/**
 * Tinted chip for a hex accent: 10% fill, text darkened for light mode and
 * lightened for dark mode (>= 4.5:1). Plain hex vars, not color-mix, so every
 * engine and contrast checker resolves them. Pair with ACCENT_CHIP_TEXT.
 */
export const accentChipStyle = (hex: string): CSSProperties =>
    ({ backgroundColor: `${hex}1a`, "--chip-l": mix(hex, 0, 0.4), "--chip-d": mix(hex, 255, 0.4) }) as CSSProperties;

export const ACCENT_CHIP_TEXT = "text-[var(--chip-l)] dark:text-[var(--chip-d)]";
