import { BadRequestException } from "@nestjs/common";

/** The field types the Schema Builder offers (apps/studio/mocks/schema.ts FIELD_TYPES).
 *  ponytail: a copy, because the shared package ships through a built dist; keep the two in step. */
export const FIELD_TYPES = ["Text", "Rich text", "Number", "Boolean", "Date", "Media", "Reference", "Slug", "URL", "Component", "DynamicZone"];

/** Reject clearly broken model input: empty name, non-array fields, unknown types, empty or repeated field names. */
export function assertModelInput(name: string | undefined, schema: Record<string, unknown> | undefined): void {
    if (name !== undefined && !name.trim()) throw new BadRequestException("A content type needs a name.");
    if (!schema || schema.fields === undefined) return;
    if (!Array.isArray(schema.fields)) throw new BadRequestException("`fields` must be a list.");
    const seen = new Set<string>();
    schema.fields.forEach((f: unknown, i) => {
        const field = f as { name?: unknown; type?: unknown } | null;
        const fname = typeof field?.name === "string" ? field.name.trim() : "";
        if (!fname) throw new BadRequestException(`Field ${i + 1} needs a name.`);
        if (typeof field?.type !== "string" || !FIELD_TYPES.includes(field.type)) throw new BadRequestException(`Field "${fname}" has an unknown type${typeof field?.type === "string" ? ` "${field.type}"` : ""}. Use one of: ${FIELD_TYPES.join(", ")}.`);
        const key = fname.toLowerCase();
        if (seen.has(key)) throw new BadRequestException(`Two fields are named "${fname}".`);
        seen.add(key);
    });
}
