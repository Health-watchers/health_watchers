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
    // Ban hardcoded localhost URLs (#1807) and reading/writing auth tokens in
    // Web Storage (#1806) anywhere in src/ outside test files.
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/**/*.spec.ts', 'src/**/*.spec.tsx', 'src/**/__tests__/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[value=/localhost:/i]',
          message:
            'Do not hardcode localhost URLs in src/. Import API_V1, API_URL, or webConfig from @/lib/config or @/lib/api.',
        },
        {
          selector: 'TemplateElement[value.raw=/localhost:/i]',
          message:
            'Do not hardcode localhost URLs in src/. Import API_V1, API_URL, or webConfig from @/lib/config or @/lib/api.',
        },
        {
          selector:
            'CallExpression[callee.object.name=/^(localStorage|sessionStorage)$/][arguments.0.value=/^(accessToken|refreshToken|portalAccessToken|portalRefreshToken|authToken|idToken)$/i]',
          message:
            'Do not read or store auth tokens in Web Storage. Authentication uses httpOnly cookies via apiV1Fetch / credentials: "include".',
        },
        {
          selector:
            'CallExpression[callee.object.property.name=/^(localStorage|sessionStorage)$/][arguments.0.value=/^(accessToken|refreshToken|portalAccessToken|portalRefreshToken|authToken|idToken)$/i]',
          message:
            'Do not read or store auth tokens in Web Storage. Authentication uses httpOnly cookies via apiV1Fetch / credentials: "include".',
        },
      ],
    },
  },
  {
    ignores: ['dist/**', 'node_modules/**', '.next/**'],
  },
];
