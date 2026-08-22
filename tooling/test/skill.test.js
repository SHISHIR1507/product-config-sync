/**
 * The Skill is documentation the model acts on, so it can go stale in ways a reader
 * would not notice: a platform term added to the schema but not to the table, a tool
 * renamed, a parameter never mentioned. These tests fail when that happens.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PLATFORM_POLICY_TERMS, PLATFORM_PREMIUM_TERMS } from '../../app/src/validate.js';
import { TOOL_NAMES } from '../mcp-server/server.js';

const SKILL = readFileSync(fileURLToPath(new URL('../../.claude/skills/product-config-sync/SKILL.md', import.meta.url)), 'utf8');
const SCHEMA = JSON.parse(readFileSync(fileURLToPath(new URL('../../app/products.schema.json', import.meta.url)), 'utf8'));

test('the Skill has the frontmatter that makes it discoverable', () => {
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(SKILL);
  assert.ok(frontmatter, 'no frontmatter block');
  assert.match(frontmatter[1], /^name: product-config-sync$/m);
  assert.match(frontmatter[1], /^description: .{40,}/m);
});

test('the Skill names every tool the server exposes', () => {
  for (const name of TOOL_NAMES) {
    assert.ok(SKILL.includes(name), `SKILL.md never mentions ${name}`);
  }
});

test('the Skill does not reference a tool that does not exist', () => {
  const mentioned = new Set(
    [...SKILL.matchAll(/`([a-z][a-z0-9_]{4,})`/g)]
      .map((m) => m[1])
      .filter((token) => token.includes('_') && /^(list|get|read|preview|propose|apply|write|delete|create|update)_/.test(token)),
  );
  for (const token of mentioned) {
    assert.ok(TOOL_NAMES.includes(token), `SKILL.md refers to a tool that does not exist: ${token}`);
  }
});

test('the platform policy terms in the Skill match the schema', () => {
  // The Skill states them as prose: "5, 10, 15, 20, 25, 30, 35, 40".
  const listed = PLATFORM_POLICY_TERMS.join(', ');
  assert.ok(SKILL.includes(listed), `SKILL.md should list the policy terms as "${listed}"`);
});

test('the premium payment terms in the Skill match the schema', () => {
  for (const term of PLATFORM_PREMIUM_TERMS) {
    assert.ok(SKILL.includes(`\`${term}\``), `SKILL.md never lists premium payment term ${term}`);
  }
});

test('every eligibility parameter is documented in the Skill', () => {
  for (const parameter of Object.keys(SCHEMA.$defs.eligibility.properties)) {
    assert.ok(SKILL.includes(parameter), `SKILL.md never documents the ${parameter} parameter`);
  }
});

test('the Skill marks the right parameters mandatory', () => {
  const required = SCHEMA.$defs.eligibility.required;
  const table = SKILL.slice(SKILL.indexOf('| Parameter |'));
  for (const line of table.split('\n').filter((l) => l.startsWith('| `'))) {
    const parameter = /`([a-zA-Z]+)`/.exec(line)[1];
    const saysMandatory = /\|\s*yes\s*\|/.test(line);
    assert.equal(saysMandatory, required.includes(parameter), `SKILL.md is wrong about ${parameter} being mandatory`);
  }
});

test('the Skill forbids editing the config directly', () => {
  assert.match(SKILL, /Never edit `app\/products\.json` directly/);
});
