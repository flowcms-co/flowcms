import type { ContentStatus } from "@flowcms/db";

/** Content events written to the audit log with the person who acted; the
 *  dashboard's Recent activity reads them. */
export type ContentEvent =
    | "content.create"
    | "content.edit"
    | "content.tidy"
    | "content.submit"
    | "content.approve"
    | "content.request_changes"
    | "content.discard_draft"
    | "content.slug_change"
    | "content.restore"
    | "content.delete"
    | "content.restore_deleted"
    | "content.schedule"
    | "content.reschedule"
    | "content.unschedule"
    | "content.publish"
    | "content.unpublish"
    | "content.archive";

/** The event a status change stands for. Moving a live entry back to draft is an
 *  unpublish; any other move back to draft is just an edit. */
export function eventForStatusChange(from: ContentStatus, to: ContentStatus): ContentEvent {
    // A scheduled entry taken off its schedule (back to draft, review or approved) is an unschedule.
    if (from === "SCHEDULED" && (to === "DRAFT" || to === "IN_REVIEW" || to === "APPROVED")) return "content.unschedule";
    if (to === "PUBLISHED") return "content.publish";
    if (to === "IN_REVIEW") return "content.submit";
    if (to === "APPROVED") return "content.approve";
    if (to === "SCHEDULED") return "content.schedule";
    if (to === "ARCHIVED") return "content.archive";
    return from === "PUBLISHED" ? "content.unpublish" : "content.edit";
}
