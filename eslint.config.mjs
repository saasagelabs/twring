import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/.expo/**',
      '.claude/**', // agent worktrees and local settings
      'apps/mobile/android/**',
      'apps/mobile/ios/**',
      // Gradle output of the local native module (test reports carry JavaScript).
      'apps/mobile/modules/*/android/build/**',
      'apps/mobile/expo-env.d.ts',
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['apps/mobile/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
  },
  {
    // Expo Router bundles every file under src/app as a route: a test there pulls vitest into the app.
    files: ['apps/mobile/src/app/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [{ name: 'vitest', message: 'Keep tests out of src/app (it is the route tree).' }],
        },
      ],
    },
  },
  {
    // Tokens only (redesign spec section 4.2): colours and type sizes come from theme/tokens.ts.
    files: ['apps/mobile/src/app/**/*.tsx', 'apps/mobile/src/components/**/*.tsx'],
    ignores: ['**/*.test.tsx'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: String.raw`Literal[value=/^#[0-9a-fA-F]{3,8}$/]`,
          message:
            'Use a colour from usePalette() or callPalette in theme/tokens, not a raw hex value.',
        },
        {
          selector: String.raw`Literal[value=/rgba?\(|\s#[0-9a-fA-F]{6}/]`,
          message: 'Use a colour or glow token from theme/tokens, not a raw rgba() or hex value.',
        },
        {
          selector: 'Property[key.name="fontSize"][value.type="Literal"]',
          message: 'Use a size from type in theme/tokens, not a literal fontSize.',
        },
      ],
    },
  },
);
