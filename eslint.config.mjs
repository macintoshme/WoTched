// Lint (AGENTS.md: TypeScript + ESLint). Deliberately light: correctness is
// carried by the vendored conformance vectors and the core test suites.
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/dist-firefox/**', '**/web-ext-artifacts/**', '**/node_modules/**', 'test/vectors/**'] },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
    },
  },
  {
    // tests legitimately juggle untyped JSON
    files: ['**/test/**'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  }
);
