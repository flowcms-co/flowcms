import { describe, it } from "vitest";
import { RuleTester } from "eslint";
import rule from "./no-zoneless-date.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

new RuleTester().run("no-zoneless-date", rule, {
    valid: [
        { code: `new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short" })` },
        { code: `d.toLocaleDateString(undefined, { timeZone: tz })` },
        { code: `d.toLocaleTimeString("en-US", { ...opts })` },
        { code: `new Date(x).toLocaleString("en-US", { timeZone: tz })` },
        { code: `n.toLocaleString("en-US")` },
        { code: `n.toLocaleString(undefined, { minimumFractionDigits: 2 })` },
        { code: `new Date(Date.UTC(2026, 1, 1)).getUTCDate()` },
    ],
    invalid: [
        { code: `new Intl.DateTimeFormat("en-US", { month: "short" })`, errors: [{ messageId: "zone" }] },
        { code: `Intl.DateTimeFormat().resolvedOptions()`, errors: [{ messageId: "zone" }] },
        { code: `d.toLocaleDateString()`, errors: [{ messageId: "zone" }] },
        { code: `d.toLocaleTimeString(undefined, { hour: "numeric" })`, errors: [{ messageId: "zone" }] },
        { code: `new Date(x).toLocaleString()`, errors: [{ messageId: "zone" }] },
        { code: `d.toLocaleString(undefined, { month: "short", day: "numeric" })`, errors: [{ messageId: "zone" }] },
        { code: `d.getHours()`, errors: [{ messageId: "clock" }] },
        { code: `d.getFullYear() + d.getMonth()`, errors: [{ messageId: "clock" }, { messageId: "clock" }] },
        { code: `d.setHours(0, 0, 0, 0)`, errors: [{ messageId: "clock" }] },
    ],
});
