import { Suspense } from 'react';
import { cookies } from 'next/headers';
import BuildMark from './build-mark';

// integrationTests/next-16-build-scope.pw.ts rebuilds the app with a different marker in ./build-mark.js, which
// changes that client chunk's name, and checks the new build never serves this page's shell from the old one.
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
