// Longer than the cache table's 7-day expiration, so a test can tell the row's own expiry from the table's.
export const revalidate = 2592000;

export default async function LongLivedPage() {
	return (
		<div>
			<h1>Long-lived Page</h1>
			<p data-testid="timestamp">{new Date().toISOString()}</p>
		</div>
	);
}
