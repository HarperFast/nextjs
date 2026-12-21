import { Suspense } from 'react';
import { cookies } from 'next/headers';
import BuildMark from './build-mark';

async function Dynamic() {
	const jar = await cookies();
	return <p data-testid="dynamic">cookies: {jar.getAll().length}</p>;
}

export default function BuildScopePage() {
	return (
		<main>
			<h1>build-scope shell</h1>
			<BuildMark />
			<Suspense fallback={<p>loading</p>}>
				<Dynamic />
			</Suspense>
		</main>
	);
}
