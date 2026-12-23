import baseConfig from '@health-watchers/config/eslint-config';
import nextPlugin from '@next/eslint-plugin-next';
import jsxA11y from 'eslint-plugin-jsx-a11y';

export default [
  ...baseConfig,
  {
    // Web: Next.js core-web-vitals rules (migrated from legacy .eslintrc.json)
    plugins: {
      '@next/next': nextPlugin,
      'jsx-a11y': jsxA11y,
    },
    rules: {
      ...nextPlugin.configs['core-web-vitals'].rules,
      ...jsxA11y.configs.recommended.rules,
      'react/jsx-no-target-blank': 'error',
    },
  },
  {
    // Guard against module-scope QueryClient singletons (cross-request SSR PHI leak).
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['**/*.test.ts', '**/*.test.tsx', '**/__tests__/**', '**/__mocks__/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/QueryClientProvider', '@/lib/QueryClientProvider'],
              message:
                'Use QueryProvider from @/lib/QueryProvider instead of the removed module-level QueryClientProvider.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            ':matches(Program > VariableDeclaration > VariableDeclarator, Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator) > NewExpression[callee.name="QueryClient"]',
          message:
            'Do not instantiate QueryClient at module scope (causes cross-request PHI leaks during SSR). Create it inside a component via useState in QueryProvider.tsx.',
        },
        {
          selector: 'Program > ExpressionStatement > NewExpression[callee.name="QueryClient"]',
          message:
            'Do not instantiate QueryClient at module scope (causes cross-request PHI leaks during SSR). Create it inside a component via useState in QueryProvider.tsx.',
        },
      ],
    },
  },
  {
    // Ratchet for #1809: data-loading in migrated feature areas must go through
    // lib/queries hooks (which use fetchWithAuth / apiV1Fetch). Extend this
    // `files` list one feature area at a time until it covers src/app and src/components.
    files: ['src/app/encounters/**/*.tsx', 'src/components/encounters/**/*.tsx'],
    rules: {
      // Re-declares the QueryClient guard from the block above, because a later
      // config object replaces the rule's options rather than merging them.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CallExpression[callee.name="fetch"]',
          message:
            'Use a React Query hook from @/lib/queries (or fetchWithAuth/apiV1Fetch) instead of a raw fetch() call.',
        },
        {
          selector:
            ':matches(Program > VariableDeclaration > VariableDeclarator, Program > ExportNamedDeclaration > VariableDeclaration > VariableDeclarator) > NewExpression[callee.name="QueryClient"]',
          message:
            'Do not instantiate QueryClient at module scope (causes cross-request PHI leaks during SSR). Create it inside a component via useState in QueryProvider.tsx.',
        },
        {
          selector: 'Program > ExpressionStatement > NewExpression[callee.name="QueryClient"]',
          message:
            'Do not instantiate QueryClient at module scope (causes cross-request PHI leaks during SSR). Create it inside a component via useState in QueryProvider.tsx.',
        },
      ],
    },
  },
  {
    ignores: ['dist/**', 'node_modules/**', '.next/**'],
  },
];
