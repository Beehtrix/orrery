import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'node_modules', '.data', 'mcp-runtimes', 'web/src/components/ui'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // The compiler already reports unused locals (see tsconfig); this keeps `_name` for deliberately ignored values.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true }],
      // Promises that are meant to run on their own are marked with `void`.
      '@typescript-eslint/no-floating-promises': 'off',
      // Style rules of ESLint 10 that would only add noise to existing code.
      'preserve-caught-error': 'off',
      'no-useless-assignment': 'off',
    },
  },
  { files: ['server/**/*.ts', 'test/**/*.ts', 'scripts/**/*.mjs'], languageOptions: { globals: globals.node } },
  {
    files: ['web/src/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    // The classic rules only: the compiler-oriented ones of plugin v7 would flag most effects in the app.
    rules: { 'react-hooks/rules-of-hooks': 'error', 'react-hooks/exhaustive-deps': 'warn' },
  },
);
