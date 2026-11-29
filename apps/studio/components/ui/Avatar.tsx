"use client";

import { useState } from "react";
import Image from "next/image";
import { cn } from "@/lib/cn";
import { characterSrc, legacyCharacterSrc, resolveCharacter, withAvatarFallback } from "@/lib/avatar";

const initials = (name?: string | null) =>
    (name || "?")
        .split(/\s+/)
        .map((w) => w[0])
        .slice(0, 2)
        .join("")
        .toUpperCase();

/** The agent's face: a friendly helper bot in the workspace theme colour (`--color-primary`), white features, drawn on a 32 grid so it stays crisp from 16 to 64 px. */
export const AgentMascot = ({ size = 24, label, className }: { size?: number; label?: string; className?: string }) => (
    <svg
        data-agent-mascot=""
        viewBox="0 0 32 32"
        width={size}
        height={size}
        style={{ width: size, height: size }}
        className={className}
        role={label ? "img" : undefined}
        aria-label={label}
        aria-hidden={label ? undefined : true}
    >
        <path d="M16 8V5" stroke="var(--color-primary)" strokeWidth="2" strokeLinecap="round" fill="none" />
        <circle cx="16" cy="4.5" r="2" fill="var(--color-primary)" />
        <rect x="5" y="8" width="22" height="19" rx="7" fill="var(--color-primary)" />
        <circle cx="11.5" cy="16.5" r="2.2" fill="#fff" />
        <circle cx="20.5" cy="16.5" r="2.2" fill="#fff" />
        <path d="M12 21.2q4 3 8 0" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" fill="none" />
    </svg>
);

/**
 * An avatar. `agent` shows the agent picture, whatever else is passed. For a
 * person, the order of preference is: an uploaded image (`src`) → the user's
 * chosen 3D character (`character`, an `avatarStyle` key) → a character picked
 * deterministically from their `userId` → initials. Avatars are the brand-allowed
 * exception to the no-circles rule, so they're round by default (`square` opts
 * into the rounded-rectangle shape).
 */
const Avatar = ({
    userId,
    character,
    src,
    name,
    size = 36,
    square = false,
    ring = false,
    agent = false,
    className,
}: {
    userId?: string | null;
    character?: string | null;
    src?: string | null;
    name?: string | null;
    size?: number;
    square?: boolean;
    ring?: boolean;
    agent?: boolean;
    className?: string;
}) => {
    const [failed, setFailed] = useState(false);
    const shape = square ? "rounded-md" : "rounded-full";
    const cls = cn("shrink-0 bg-lavender-mist object-cover dark:bg-dark-3", shape, ring && "ring-2 ring-white dark:ring-dark-1", className);

    if (agent) {
        // The backing circle is a tint of the theme colour, so the whole mark follows the workspace accent.
        const agentCls = cn("shrink-0 bg-[color-mix(in_srgb,var(--color-primary)_14%,transparent)] dark:bg-[color-mix(in_srgb,var(--color-primary)_24%,transparent)]", shape, ring && "ring-2 ring-white dark:ring-dark-1", className);
        return <AgentMascot size={size} label={name || undefined} className={agentCls} />;
    }

    // Initials fallback (no identity, or an image failed to load).
    if (failed || (!src && !userId && !character)) {
        return (
            <span
                style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.36)) }}
                className={cn("inline-flex shrink-0 items-center justify-center bg-lavender-mist font-bold text-primary dark:bg-dark-3 dark:text-lilac", shape, ring && "ring-2 ring-white dark:ring-dark-1", className)}
            >
                {initials(name)}
            </span>
        );
    }

    // Uploaded override — arbitrary (possibly cross-origin) URL → plain <img>.
    if (src) {
        // eslint-disable-next-line @next/next/no-img-element
        return <img src={src} alt={name || "Avatar"} width={size} height={size} style={{ width: size, height: size }} loading="lazy" onError={() => setFailed(true)} className={cls} />;
    }

    // Pooled character — small local asset served as-is (`unoptimized`); skipping
    // the next/image optimizer avoids stale-cache issues when the set is swapped.
    const charKey = resolveCharacter(character, userId);
    return (
        <Image
            src={characterSrc(charKey)}
            alt={name || "Avatar"}
            width={size}
            height={size}
            style={{ width: size, height: size }}
            unoptimized
            onError={(e) => withAvatarFallback(e, legacyCharacterSrc(charKey))}
            className={cls}
        />
    );
};

/** The small agent picture before a name in a text-only row; nothing for anyone else. */
export const AgentMark = ({ kind }: { kind?: string | null }) =>
    kind === "agent" ? <Avatar agent size={16} className="mr-1.5 inline-block align-[-0.1875rem]" /> : null;

export default Avatar;
