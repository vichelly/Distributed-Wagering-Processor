// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Sensors that keep the financial invariants from regressing:
 * - no floating point money: parseFloat / Number() / toFixed / Math.round are
 *   forbidden outside the Money value object;
 * - layer boundaries: domain code cannot import frameworks, ORM, AWS or Bun.
 */
const MONEY_FILE = 'src/shared/domain/money.ts';

const floatingPointMoney = [
  { selector: "CallExpression[callee.name='parseFloat']", message: 'Money must never go through floating point: use Money.from().' },
  { selector: "CallExpression[callee.object.name='Number'][callee.property.name='parseFloat']", message: 'Money must never go through floating point: use Money.from().' },
  { selector: "CallExpression[callee.name='Number']", message: 'Avoid Number(): parse integers with Number.parseInt and money with Money.from().' },
  { selector: "CallExpression[callee.property.name='toFixed']", message: 'toFixed() implies floating point money: use Money#toJSON().' },
  { selector: "CallExpression[callee.object.name='Math'][callee.property.name='round']", message: 'Math.round on money is forbidden: Money is exact.' },
];

const frameworkImports = {
  patterns: [
    { group: ['@nestjs/*'], message: 'domain/ must not depend on NestJS.' },
    { group: ['@mikro-orm/*', 'pg', 'kysely'], message: 'domain/ must not depend on the ORM or the database driver.' },
    { group: ['@aws-sdk/*'], message: 'domain/ must not depend on AWS.' },
    { group: ['bun', 'bun:*', 'zod', 'pino', 'express'], message: 'domain/ must stay framework-free.' },
    { group: ['**/infrastructure/**', '**/http/**', '**/messaging/**', '**/application/**'], message: 'domain/ must not depend on outer layers.' },
  ],
};

export default tseslint.config(
  { ignores: ['node_modules', 'dist', 'coverage', 'openspec', '**/*.d.ts'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { Bun: 'readonly', process: 'readonly', console: 'readonly', Buffer: 'readonly', performance: 'readonly' },
    },
    rules: {
      'no-restricted-syntax': ['error', ...floatingPointMoney],
      'no-restricted-globals': ['error', { name: 'parseFloat', message: 'Money must never go through floating point.' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // Off on purpose: Nest DI needs value imports of constructor parameter classes (emitDecoratorMetadata).
      '@typescript-eslint/consistent-type-imports': 'off',
      'no-console': ['error', { allow: ['error'] }],
    },
  },
  {
    files: [MONEY_FILE],
    rules: { 'no-restricted-syntax': 'off', 'no-restricted-globals': 'off' },
  },
  {
    // Formats latencies and rates in the load-test report — never money.
    files: ['test/load/**/*.ts'],
    rules: { 'no-restricted-syntax': 'off' },
  },
  {
    files: ['src/**/domain/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', frameworkImports] },
  },
  {
    files: ['src/**/application/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['**/infrastructure/**', '**/http/**', '**/messaging/**'], message: 'application/ must not depend on adapters.' },
            { group: ['@mikro-orm/*', 'pg', '@aws-sdk/*', 'express'], message: 'application/ talks to infrastructure through ports.' },
          ],
        },
      ],
    },
  },
  {
    files: ['test/**/*.ts', 'scripts/**/*.ts', 'src/shared/infrastructure/persistence/migrate.ts'],
    rules: { 'no-console': 'off', '@typescript-eslint/no-non-null-assertion': 'off' },
  },
);
