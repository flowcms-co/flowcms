/**
 * Dates shown to people follow the workspace time zone, never the browser's.
 * Flags date formatting and reading that has no explicit time zone:
 *  - Intl.DateTimeFormat(...) without a `timeZone` option;
 *  - toLocaleDateString / toLocaleTimeString without `timeZone`;
 *  - toLocaleString on a date (new Date(...) or date/time options) without `timeZone`;
 *  - getHours / getMinutes / getDate / getDay / getMonth / getFullYear / setHours (browser-zone clock).
 * Use formatInZone / zonedClock / zonedToUtc from @flowcms/shared/time, or lib/format.ts.
 */
const CLOCK = new Set(["getHours", "getMinutes", "getDate", "getDay", "getMonth", "getFullYear", "setHours", "setDate", "setMonth"]);
const DATE_KEYS = new Set(["year", "month", "day", "weekday", "hour", "minute", "second", "dateStyle", "timeStyle", "timeZoneName"]);

const keys = (obj) =>
    obj && obj.type === "ObjectExpression"
        ? obj.properties.map((p) => (p.type === "Property" && !p.computed ? (p.key.name ?? p.key.value) : p.type === "SpreadElement" ? "..." : null))
        : [];
const hasZone = (obj) => keys(obj).some((k) => k === "timeZone" || k === "...");
const isDateObject = (n) => n && n.type === "NewExpression" && n.callee.type === "Identifier" && n.callee.name === "Date";
const isIntlDtf = (c) =>
    c.type === "MemberExpression" && c.object.type === "Identifier" && c.object.name === "Intl" && c.property.name === "DateTimeFormat";

/** @type {import("eslint").Rule.RuleModule} */
const rule = {
    meta: {
        type: "problem",
        schema: [],
        messages: {
            zone: "Format dates in the workspace time zone: use formatInZone / lib/format.ts, or pass a `timeZone` option.",
            clock: "{{name}}() reads the browser's clock zone. Use zonedClock / zonedWall / zonedToUtc from @flowcms/shared/time.",
        },
    },
    create(context) {
        const check = (node) => {
            const c = node.callee;
            if (isIntlDtf(c)) {
                if (!hasZone(node.arguments[1])) context.report({ node, messageId: "zone" });
                return;
            }
            if (c.type !== "MemberExpression" || c.computed) return;
            const name = c.property.name;
            if (CLOCK.has(name) && node.type === "CallExpression") {
                context.report({ node, messageId: "clock", data: { name } });
                return;
            }
            if (node.type !== "CallExpression") return;
            const opts = node.arguments[1];
            if (name === "toLocaleDateString" || name === "toLocaleTimeString") {
                if (!hasZone(opts)) context.report({ node, messageId: "zone" });
            } else if (name === "toLocaleString") {
                const dateLike = isDateObject(c.object) || keys(opts).some((k) => DATE_KEYS.has(k));
                if (dateLike && !hasZone(opts)) context.report({ node, messageId: "zone" });
            }
        };
        return { CallExpression: check, NewExpression: check };
    },
};

export default rule;
