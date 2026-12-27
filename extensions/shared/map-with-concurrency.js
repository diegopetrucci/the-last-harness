// Generated from extensions/shared/map-with-concurrency.ts by scripts/runtime-typescript.mjs; edit the source, not this file.
export async function mapWithConcurrency(items, limit, fn) {
    const results = Array.from({ length: items.length });
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}
