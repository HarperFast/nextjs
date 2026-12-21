import { Resource, databases } from 'harper';

/**
 * Each nextjs_isr_cache row with the time Harper will expire it, which no operation or REST query returns.
 */
export class IsrRows extends Resource {
	static async get() {
		const table = databases.harperfast_nextjs?.nextjs_isr_cache;
		const rows = [];
		if (!table) return rows;
		for await (const { id, lastModified } of table.search({ conditions: [] })) {
			rows.push({ id, lastModified, expiresAt: (await table.get(id))?.getExpiresAt() });
		}
		return rows;
	}
}
