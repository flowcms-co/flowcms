/** Up to this many selected items are copied straight away; more go to the background queue. */
export const DIRECT_DUPLICATE_MAX = 10;
const PARALLEL = 2;

export const duplicatesDirectly = (count: number) => count > 0 && count <= DIRECT_DUPLICATE_MAX;

/**
 * Copy each id with `copy` (two at a time). `onCopied` runs as soon as each copy exists,
 * so the new row can show at once. One failure never stops the others.
 */
export async function duplicateMany<T>(
    ids: string[],
    copy: (id: string) => Promise<T>,
    onCopied: (item: T, id: string) => void,
): Promise<{ done: number; failed: { id: string; reason: string }[] }> {
    let next = 0;
    let done = 0;
    const failed: { id: string; reason: string }[] = [];
    const lane = async () => {
        while (next < ids.length) {
            const id = ids[next++];
            try {
                onCopied(await copy(id), id);
                done++;
            } catch (e) {
                failed.push({ id, reason: e instanceof Error ? e.message : "Failed" });
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, ids.length) }, lane));
    return { done, failed };
}
