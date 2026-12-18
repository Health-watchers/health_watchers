import baseConfig from '@health-watchers/config/eslint-config';
import nextPlugin from '@next/eslint-plugin-next';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import pluginReact from 'eslint-plugin-react';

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
    ignores: ['dist/**', 'node_modules/**', '.next/**'],
  },
];
