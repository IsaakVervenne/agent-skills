import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['**/node_modules/', '**/.shots/'] },
  js.configs.recommended,
  {
    // The engine runs in Node, and parts of it run inside the page through page.evaluate.
    files: ['**/*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: { 'no-empty': ['error', { allowEmptyCatch: true }] },
  },
  { files: ['examples/**/*.js'], languageOptions: { globals: globals.browser, sourceType: 'script' } },
];
