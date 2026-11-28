import type { NextFunction, Request, Response } from "express";

/** Postgres rejects NUL (\u0000) in text and jsonb, which would surface as a 500. Strip it, in place. */
export function stripNul<T>(v: T): T {
    if (typeof v === "string") return (v.includes("\u0000") ? v.replace(/\u0000/g, "") : v) as T;
    if (Array.isArray(v)) {
        v.forEach((x, i) => (v[i] = stripNul(x)));
    } else if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
        const o = v as Record<string, unknown>;
        for (const k of Object.keys(o)) o[k] = stripNul(o[k]);
    }
    return v;
}

/** Express middleware: clean the body and the query string before anything reads them. */
export function stripNulMiddleware(req: Request, _res: Response, next: NextFunction) {
    if (req.body) req.body = stripNul(req.body);
    if (req.query) stripNul(req.query);
    next();
}
