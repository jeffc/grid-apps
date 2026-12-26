// Run with: node --experimental-vm-modules test/remove-dead-moto-service.mjs
// Absence hygiene test verifying the unreachable src/moto/service.js service
// worker stays deleted and nothing in src/ or web/ imports or references it.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDirectory, '..');
const removedServicePath = path.join(repoRoot, 'src', 'moto', 'service.js');

// 1. The dead service worker file must not exist.
assert.equal(
    existsSync(removedServicePath),
    false,
    'src/moto/service.js must remain deleted'
);

/**
 * Recursively collect regular file paths under a root directory.
 */
function collectFiles(rootDir) {
    const filePaths = [];
    const entries = readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(rootDir, entry.name);
        if (entry.isDirectory()) {
            filePaths.push(...collectFiles(fullPath));
        } else if (entry.isFile()) {
            filePaths.push(fullPath);
        }
    }
    return filePaths;
}

const textExtensions = new Set(['.js', '.mjs', '.cjs', '.ts', '.html', '.htm', '.css', '.json', '.md', '.txt']);

// 2. Zero files under src/ or web/ may reference moto/service.
const motoServiceMatches = [];
for (const subdir of ['src', 'web']) {
    const files = collectFiles(path.join(repoRoot, subdir));
    for (const filePath of files) {
        if (!textExtensions.has(path.extname(filePath).toLowerCase())) {
            continue;
        }
        const content = readFileSync(filePath, 'utf8');
        if (content.includes('moto/service')) {
            motoServiceMatches.push(path.relative(repoRoot, filePath));
        }
    }
}
assert.deepEqual(
    motoServiceMatches,
    [],
    `Unexpected references to moto/service: ${motoServiceMatches.join(', ')}`
);

// 3. Zero files under src/moto/ may import a relative ./service module.
const relativeImportMatches = [];
const relativeServicePattern = /['"]\.\/service(?:\.js)?['"]/;
for (const filePath of collectFiles(path.join(repoRoot, 'src', 'moto'))) {
    if (!textExtensions.has(path.extname(filePath).toLowerCase())) {
        continue;
    }
    const content = readFileSync(filePath, 'utf8');
    if (relativeServicePattern.test(content)) {
        relativeImportMatches.push(path.relative(repoRoot, filePath));
    }
}
assert.deepEqual(
    relativeImportMatches,
    [],
    `Unexpected relative ./service imports in src/moto/: ${relativeImportMatches.join(', ')}`
);

// 4. Confirm the active service worker at web/boot/service.js remains wired up.
const activeServicePath = path.join(repoRoot, 'web', 'boot', 'service.js');
assert.equal(existsSync(activeServicePath), true, 'web/boot/service.js should remain present');
const bootIndexHtml = readFileSync(path.join(repoRoot, 'web', 'boot', 'index.html'), 'utf8');
assert.equal(
    bootIndexHtml.includes("register('/boot/service.js'"),
    true,
    'web/boot/index.html should continue registering /boot/service.js'
);

console.log('remove-dead-moto-service: PASS');
