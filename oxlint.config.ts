import { defineConfig } from 'oxlint';
import harper from '@harperfast/code-guidelines/oxlint';

export default defineConfig({
	extends: [harper],
	ignorePatterns: ['fixtures/**'],
	rules: {
		'typescript/no-floating-promises': [
			'error',
			{
				allowForKnownSafeCalls: [{ from: 'package', package: 'node:test', name: ['describe', 'it', 'suite', 'test'] }],
			},
		],
	},
});
