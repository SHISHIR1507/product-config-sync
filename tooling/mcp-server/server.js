/**
 * MCP server for product-config-sync.
 *
 * Five tools, and deliberately no write_file. The only mutation the model can reach
 * is propose_config_change, which validates before it creates a branch. An invalid
 * config cannot reach GitHub even if the model insists.
 *
 * What is a tool here and what is not follows one rule: a tool is a capability the
 * model does not otherwise have. Reading a spreadsheet and talking to GitHub qualify.
 * Deciding whether a row is a new product or an edit to an existing one does not -
 * that is judgement, and it stays with the model.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename } from 'node:path';
import { Octokit } from '@octokit/rest';

import { parseWorkbook, normaliseRecords, toEligibility } from '../lib/workbook.js';
import { applyRows, renderPullRequestBody, diffProduct, duplicateCodes } from '../lib/merge.js';
import { validateProducts, findLikelyTypo } from '../../app/src/validate.js';
import { openConfigPullRequest, findOpenProposalsFor, resolveRepo, resolveToken, CONFIG_PATH } from '../lib/github.js';

const LOCAL_CONFIG = fileURLToPath(new URL('../../app/products.json', import.meta.url));

export const loadLocalConfig = () => JSON.parse(readFileSync(LOCAL_CONFIG, 'utf8'));

/**
 * The config as it exists on the default branch right now.
 *
 * A proposal is merged against this rather than against the local checkout: if the
 * checkout is behind, merging against it would silently revert whatever landed in
 * between.
 */
export async function loadRemoteConfig() {
  const octokit = new Octokit({ auth: resolveToken() });
  const { owner, repo } = resolveRepo();
  const { data: repoInfo } = await octokit.repos.get({ owner, repo });
  const { data: file } = await octokit.repos.getContent({
    owner, repo, path: CONFIG_PATH, ref: repoInfo.default_branch,
  });
  return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
}

const text = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});
const failure = (message) => ({ content: [{ type: 'text', text: message }], isError: true });

/**
 * Permissive on purpose. The real gate is validateProducts() on the merged result,
 * so there is one definition of valid rather than two that can drift apart.
 */
const eligibilitySchema = z.object({
  entryAge: z.object({ min: z.number().int().optional(), max: z.number().int().optional() }).optional(),
  policyTerm: z.object({ allowed: z.array(z.number().int()).optional() }).optional(),
  sumAssured: z.object({ min: z.number().int().optional(), max: z.number().int().optional() }).optional(),
  premiumPaymentTerm: z.object({ allowed: z.array(z.string()).optional() }).optional(),
  smoker: z.object({ allowed: z.boolean().optional() }).optional(),
  annualIncome: z.object({ min: z.number().int().optional() }).optional(),
}).optional();

const changeSchema = z.object({
  code: z.string().describe('Product code, e.g. ICICI_TL_01'),
  name: z.string().optional(),
  status: z.enum(['active', 'draft', 'withdrawn']).optional(),
  eligibility: eligibilitySchema,
  blanks: z.array(z.object({
    field: z.string().describe('Dotted path within eligibility, e.g. entryAge.max'),
    cell: z.string().describe('Spreadsheet cell the value was expected in, e.g. D3'),
  })).optional().describe('Recognised columns the sheet left empty for this product'),
  source: z.string().optional()
    .describe('Which spreadsheet this product came from. Required when several were supplied at once'),
});

const sourceFileSchema = z.union([z.string(), z.array(z.string()).min(1)]);

/**
 * Refuse to create a product whose code looks like a mistyped existing one, unless a
 * human has explicitly confirmed it. Creating ICICI_TL_1 alongside ICICI_TL_01 is
 * the failure nobody notices until two near-identical products are on sale.
 */
function suspectedTypos(config, changes, confirmed = []) {
  const existing = Object.keys(config);
  return changes
    .filter((c) => !existing.includes(c.code) && !confirmed.includes(c.code))
    .map((c) => ({ code: c.code, meant: findLikelyTypo(c.code, existing) }))
    .filter((c) => c.meant !== null);
}

/** "a.xlsx" or "a.xlsx and 2 more sheets" - a pull request title has to stay short. */
function describeSources(sourceFile) {
  const sources = Array.isArray(sourceFile) ? sourceFile : [sourceFile];
  return sources.length === 1 ? sources[0] : `${sources[0]} and ${sources.length - 1} more sheets`;
}

function buildProposal(config, changes) {
  const rows = changes.map((c, i) => ({
    ...c,
    rowNumber: c.rowNumber ?? i + 2,
    eligibility: c.eligibility ?? {},
    blanks: c.blanks ?? [],
  }));
  const { next, results } = applyRows(config, rows);
  const validation = validateProducts(next);
  return { next, results, validation };
}

/**
 * Single source of truth for the tool surface. The Skill is checked against this list
 * so documentation cannot drift away from what the server actually exposes.
 */
export const TOOL_NAMES = [
  'list_products',
  'get_product_config',
  'read_spreadsheet',
  'normalize_rows',
  'preview_config_change',
  'propose_config_change',
];

/**
 * @param {{readConfig?: () => object|Promise<object>}} options
 *   readConfig backs the read-only tools. Locally that is the checkout; when hosted it
 *   is GitHub, because a deployed copy of the file goes stale the moment a PR merges.
 *   propose_config_change always merges against GitHub regardless.
 */
export function createServer({ readConfig = loadLocalConfig } = {}) {
const server = new McpServer({ name: 'product-config-sync', version: '0.1.0' });

server.registerTool(
  'list_products',
  {
    title: 'List products',
    description: 'Every product currently in the configuration, with its code, name and status.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => text(Object.entries(await readConfig()).map(([code, p]) => ({ code, name: p.name, status: p.status }))),
);

server.registerTool(
  'get_product_config',
  {
    title: 'Get product config',
    description:
      'The stored eligibility configuration for one product. Returns exists:false for an unknown code, '
      + 'along with the existing code it may be a mistyping of.',
    inputSchema: { code: z.string().describe('Product code, e.g. ICICI_TL_01') },
    annotations: { readOnlyHint: true },
  },
  async ({ code }) => {
    const config = await readConfig();
    if (config[code]) return text({ exists: true, code, config: config[code] });
    return text({
      exists: false,
      code,
      likelyTypoOf: findLikelyTypo(code, Object.keys(config)),
      knownCodes: Object.keys(config),
    });
  },
);

server.registerTool(
  'read_spreadsheet',
  {
    title: 'Read an eligibility spreadsheet',
    description:
      'Parse a product eligibility .xlsx into typed values. Handles Indian shorthand (5L, 2Cr), '
      + 'grouping separators, yes/no spellings and term lists, and matches columns by header name in any order. '
      + 'Reports blank cells and unreadable cells with their addresses rather than guessing at them.',
    inputSchema: { path: z.string().describe('Absolute path to the .xlsx file') },
    annotations: { readOnlyHint: true },
  },
  async ({ path }) => {
    try {
      const { sheetName, rows, unknownColumns } = await parseWorkbook(path);
      return text({
        sourceFile: basename(path),
        sheetName,
        unknownColumns,
        rows: rows.map((r) => ({
          rowNumber: r.rowNumber,
          code: r.code,
          name: r.name,
          status: r.status,
          eligibility: toEligibility(r.values),
          blanks: r.blanks,
          errors: r.errors,
        })),
      });
    } catch (error) {
      return failure(`Could not read ${path}: ${error.message}`);
    }
  },
);

server.registerTool(
  'normalize_rows',
  {
    title: 'Normalise transcribed spreadsheet rows',
    description:
      'Convert rows transcribed from a spreadsheet into typed eligibility values. Use this when you can see '
      + 'the spreadsheet contents but the file is not on this machine - transcribe each product as an object '
      + 'of column header to cell value, copied exactly as written, and this tool does the conversion. '
      + 'Never convert 5L or 2Cr or a term list yourself; pass the text through and let this handle it.',
    inputSchema: {
      records: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])))
        .min(1)
        .describe('One object per product, keyed by column header exactly as it appears in the sheet'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ records }) => {
    const { rows, unknownColumns } = normaliseRecords(records);
    return text({
      unknownColumns,
      rows: rows.map((r) => ({
        code: r.code,
        name: r.name,
        status: r.status,
        eligibility: toEligibility(r.values),
        blanks: r.blanks,
        errors: r.errors,
      })),
    });
  },
);

server.registerTool(
  'preview_config_change',
  {
    title: 'Preview a config change',
    description:
      'Dry run. Merges the given changes into the current configuration and reports what would change, '
      + 'whether the result is valid, and the pull request body that would be written. Creates nothing.',
    inputSchema: {
      changes: z.array(changeSchema).min(1),
      sourceFile: sourceFileSchema.optional().describe('Spreadsheet, or spreadsheets, the changes came from'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ changes, sourceFile = 'spreadsheet' }) => {
    const config = await readConfig();
    const { results, validation } = buildProposal(config, changes);
    return text({
      valid: validation.ok,
      errors: validation.errors,
      warnings: validation.warnings,
      suspectedTypos: suspectedTypos(config, changes),
      duplicateCodes: duplicateCodes(changes),
      summary: results.map((r) => ({
        code: r.code, status: r.status,
        changes: r.changes.map((c) => `${c.path}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`),
        notes: r.notes.map((n) => n.message),
      })),
      pullRequestBody: renderPullRequestBody({
        results, sourceFile, warnings: validation.warnings,
      }),
    });
  },
);

server.registerTool(
  'propose_config_change',
  {
    title: 'Propose a config change',
    description:
      'Validate the change and open a pull request against app/products.json. Never writes to the default '
      + 'branch and never touches any other file. Refuses if the result would be invalid, if a new product '
      + 'code looks like a mistyping of an existing one, or if an open pull request already covers the same '
      + 'products.',
    inputSchema: {
      changes: z.array(changeSchema).min(1),
      sourceFile: sourceFileSchema.describe('Name of the spreadsheet, or all of them if several were supplied'),
      confirmedNewProducts: z.array(z.string()).optional()
        .describe('Product codes a human has confirmed are genuinely new, despite resembling an existing code'),
      supersedeOpenPullRequests: z.array(z.number()).optional()
        .describe('Numbers of open pull requests a human has agreed to open a second proposal alongside'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  async ({ changes, sourceFile, confirmedNewProducts = [], supersedeOpenPullRequests = [] }) => {
    let config;
    try {
      config = await loadRemoteConfig();
    } catch (error) {
      return failure(`Could not read the current config from GitHub: ${error.message}`);
    }

    const duplicates = duplicateCodes(changes);
    if (duplicates.length > 0) {
      return failure(
        'Refusing to proceed. These product codes appear more than once:\n'
        + duplicates.map((d) => `  - ${d.code} (${d.locations.join(' and ')})`).join('\n')
        + '\n\nTwo rows for one product contradict each other rather than combining. Ask the product '
        + 'owner which row is correct, and send a single row for that product.',
      );
    }

    const typos = suspectedTypos(config, changes, confirmedNewProducts);
    if (typos.length > 0) {
      return failure(
        'Refusing to proceed. These product codes are not in the configuration and look like mistypings:\n'
        + typos.map((t) => `  - ${t.code} - did you mean ${t.meant}?`).join('\n')
        + '\n\nAsk the product owner which they meant. If the code really is new, call this tool again '
        + 'listing it in confirmedNewProducts.',
      );
    }

    const { next, results, validation } = buildProposal(config, changes);

    if (!validation.ok) {
      return failure(
        'Refusing to proceed. The resulting configuration would be invalid:\n'
        + validation.errors.map((e) => `  - ${e.path}: ${e.message}`).join('\n')
        + '\n\nNo branch was created. Report these to the product owner against the cells they came from.',
      );
    }

    if (results.every((r) => r.status === 'unchanged')) {
      return text('No pull request opened: every product in the sheet already matches the stored configuration.');
    }

    const touchedCodes = results.filter((r) => r.status !== 'unchanged').map((r) => r.code);
    let existing = [];
    try {
      existing = (await findOpenProposalsFor(touchedCodes))
        .filter((pr) => !supersedeOpenPullRequests.includes(pr.number));
    } catch {
      // A failure to list pull requests should not block a legitimate change; the
      // worst case is the duplicate this check exists to prevent, which a human sees.
    }

    if (existing.length > 0) {
      return failure(
        'Refusing to proceed. An open pull request already changes '
        + [...new Set(existing.flatMap((pr) => pr.codes))].join(', ') + ':\n'
        + existing.map((pr) => `  - #${pr.number} ${pr.title}\n    ${pr.url}`).join('\n')
        + '\n\nA second proposal for the same products would conflict with it. Ask whether that pull '
        + 'request should be merged or closed first. If a separate proposal is genuinely wanted anyway, '
        + 'call this tool again listing those numbers in supersedeOpenPullRequests.',
      );
    }

    const stamp = new Date().toISOString().slice(0, 10);
    const touched = results.filter((r) => r.status !== 'unchanged');
    const title = touched.length === 1
      ? `Update ${touched[0].name} eligibility from ${describeSources(sourceFile)}`
      : `Update ${touched.length} product configurations from ${describeSources(sourceFile)}`;

    try {
      const pr = await openConfigPullRequest({
        codes: touched.map((r) => r.code),
        content: `${JSON.stringify(next, null, 2)}\n`,
        title,
        body: renderPullRequestBody({ results, sourceFile, warnings: validation.warnings }),
        stamp,
      });
      return text({
        pullRequest: pr.url,
        branch: pr.branch,
        changed: touched.map((r) => ({ code: r.code, status: r.status })),
        warnings: validation.warnings,
      });
    } catch (error) {
      return failure(`Validation passed but the pull request could not be opened: ${error.message}`);
    }
  },
);

  return server;
}
