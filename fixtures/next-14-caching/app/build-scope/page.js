import BuildMark from './build-mark';

export const revalidate = 3600;

export default function BuildScopePage() {
	return (
		<main>
			<h1>build-scope page</h1>
			<BuildMark />
		</main>
	);
}
