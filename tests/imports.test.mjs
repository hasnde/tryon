// Static guard: every named import in public/src/*.js must exist as an export in the module it
// points to. Several modules import from absolute browser URLs (/vendor/...) and cannot be loaded in
// Node, so this checks the source text instead of importing them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/engine');
const files = fs.readdirSync(SRC).filter((f) => f.endsWith('.js'));

function exportsOf(text) {
  const names = new Set();
  for (const m of text.matchAll(/^export\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of text.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(',')) names.add(part.trim().split(/\s+as\s+/).pop());
  return names;
}

test('every relative named import resolves to a real export', () => {
  const problems = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(SRC, f), 'utf8');
    for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'(\.\/[^']+)'/g)) {
      const target = path.join(SRC, m[2]);
      if (!fs.existsSync(target)) {
        problems.push(`${f}: imports missing file ${m[2]}`);
        continue;
      }
      const have = exportsOf(fs.readFileSync(target, 'utf8'));
      for (const raw of m[1].split(',')) {
        const name = raw.trim().split(/\s+as\s+/)[0];
        if (name && !have.has(name)) problems.push(`${f}: '${name}' is not exported by ${m[2]}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('the guard itself works: it would flag a missing export', () => {
  const have = exportsOf('export function a() {}\nexport const b = 1;\nexport class C {}\nexport { d, e as f };');
  assert.deepEqual([...have].sort(), ['C', 'a', 'b', 'd', 'f']);
});
