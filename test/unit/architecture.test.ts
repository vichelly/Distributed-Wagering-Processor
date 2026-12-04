import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = `${join(import.meta.dir, '..', '..')}/`;
const IMPORT = /^\s*import\s[^'"]*['"]([^'"]+)['"]/gm;

function importsOf(file: string): string[] {
  const source = readFileSync(`${ROOT}${file}`, 'utf8');
  return [...source.matchAll(IMPORT)].map((match) => match[1] as string);
}

function filesMatching(pattern: string): string[] {
  return [...new Glob(pattern).scanSync({ cwd: ROOT })];
}

const FORBIDDEN_IN_DOMAIN = [/^@nestjs\//, /^@mikro-orm\//, /^@aws-sdk\//, /^pg$/, /^bun/, /^zod$/, /^pino/, /^express$/];
const OUTER_LAYERS = /\/(application|infrastructure|http|messaging)\//;

describe('architecture', () => {
  const domainFiles = filesMatching('src/**/domain/**/*.ts');

  test('there is a domain layer to check', () => {
    expect(domainFiles.length).toBeGreaterThan(5);
  });

  test.each(domainFiles)('%s imports no framework, driver or outer layer', (file) => {
    const offending = importsOf(file).filter(
      (specifier) =>
        FORBIDDEN_IN_DOMAIN.some((pattern) => pattern.test(specifier)) ||
        (specifier.startsWith('.') && OUTER_LAYERS.test(`/${specifier}/`)),
    );
    expect(offending).toEqual([]);
  });

  test.each(filesMatching('src/**/application/**/*.ts'))('%s does not depend on adapters', (file) => {
    const offending = importsOf(file).filter(
      (specifier) =>
        /^(@mikro-orm\/|@aws-sdk\/|pg$|express$)/.test(specifier) ||
        (specifier.startsWith('.') && /\/(infrastructure|http|messaging)\//.test(`/${specifier}/`)),
    );
    expect(offending).toEqual([]);
  });

  test('money never travels as a JS number in source code', () => {
    const offenders = filesMatching('src/**/*.ts')
      .filter((file) => file !== 'src/shared/domain/money.ts')
      .filter((file) => /\bparseFloat\(|\.toFixed\(/.test(readFileSync(`${ROOT}${file}`, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
