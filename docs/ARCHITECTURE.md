# Architecture

## The problem

Insurance product owners decide what a product will sell: minimum entry age, which
policy terms are offered, sum assured limits, whether smokers are eligible. They record
those decisions in spreadsheets, which is the tool they know.

The application reads those decisions as JSON. Between the two sits a translation step
that today is a human reading a sheet and editing a config — slow, and silently lossy
in ways nobody notices until a product is on sale with the wrong limits.

This system closes that gap without asking product owners to learn anything new.

## What it is

A **Skill** that knows what an eligibility sheet means, and an **MCP server** whose only
mutating capability is to open a pull request. The product owner attaches their
spreadsheet in Claude and gets back a pull request written in their own language.
Nothing goes live until a human merges it.

```
Product owner attaches .xlsx
          │
          ▼
    Skill          knows the schema, the column vocabulary, the merge policy,
                   and — most of its length — when to stop and ask instead of guess
          │
          ▼
    Tools          read or transcribe the sheet → typed values, deterministically
          │
          ▼
    Validator      schema → semantic → cross-product.  Fails here, no branch exists.
          │
          ▼
    GitHub         branch + commit + pull request against app/products.json
          │
          ▼
    Human          approves a diff written in business language
```

## The three-way split

This is the decision everything else follows from.

| | Carries | Example |
| --- | --- | --- |
| **Skill** | Meaning, and judgement | "Is this row a new product or an edit? Is this blank cell deliberate?" |
| **Tools** | Capability the model lacks | Reading a binary `.xlsx`; talking to GitHub |
| **Validator** | Enforcement | "A 12-year policy term does not exist on this platform" |

The line between them: **anything whose violation must be impossible belongs in code,
not in a prompt.** A prompt is advice, and advice gets dropped under context pressure.
So the Skill does not restate validation rules — it covers the four things that are
genuinely judgement, and the words to use when escalating.

What is *not* a tool matters as much as what is. There is no `write_file`. Deciding
whether a row creates or updates a product is judgement, so it stays with the model.
Converting `5L` to `500000` has one right answer, so it does not.

## The crux: the parser is a tool, not a prompt

Turning `5L` into `500000`, or `"10, 15, 20"` into `[10, 15, 20]`, is arithmetic with a
single correct answer. Asking a model to do it adds variance and buys nothing. So the
spreadsheet is read by `tooling/lib/workbook.js`, deterministically, and the model's
work begins from clean typed values.

Columns are matched by header name, never by position — product owners reorder and
rename them. `Min Age`, `Minimum Age`, `Age From` and `Entry Age Min` all reach the same
field; `Lifeterm` reaches `policyTerm`.

Two things are reported rather than swallowed:

- **A blank cell in a recognised column** carries its address, so the merge policy has
  something to act on and the pull request can say which value was kept.
- **An unrecognised column** is surfaced. Silently dropping a column someone filled in
  is the failure they would never notice.

### The same principle, hosted

A server running on a laptop can open a file by path. A server running in Singapore
cannot open a file on someone's phone — so `read_spreadsheet(path)` is meaningless
remotely, and the obvious fallback (let the model read the sheet and write the numbers)
throws away the entire reason the parser is a tool.

So the work splits at the seam where each side is strong. The model transcribes cells
**verbatim** — `"5L"` stays the string `"5L"` — and `normalize_rows` does the conversion
in code. A test asserts both front doors produce byte-identical config from the same
data. That property is what makes the hosted version equivalent rather than degraded.

## Design decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Merge or replace | **Merge**, reading current config first | A four-column sheet must not wipe two stored fields |
| Blank cell | Existing → keep stored value · New → leave unset · **always flagged** | Ambiguity made visible, never guessed |
| Product identity | **Mandatory `Product Code` column** | Removes name-matching entirely; a process change beats a heuristic |
| Absent product | Untouched | A sheet describes the products it names, never the ones it does not |
| New product status | `draft`, not `active` | Nothing goes on sale because a cell was blank |
| Write target | **Branch + PR**, never `main` | A human sees every change to live eligibility |
| Config location | **`products.json`**, extracted out of `.js` | The write surface becomes data, enforceable in CI |

The last one is the highest-leverage. With rules as data, the model edits a
schema-validated record rather than executable code — so it cannot alter logic, because
it never touches a file containing logic.

## Safety is structural, not prompted

Ordered from "constrains what is possible" to "catches what happened":

1. **No `write_file` tool exists.** The only mutation is `propose_config_change`.
2. **That tool validates before creating a branch.** An invalid config cannot reach
   GitHub even if the model insists.
3. **It refuses three ways**, creating nothing each time: the result would be invalid; a
   new product code looks like a mistyping of an existing one; or nothing changed.
   Overriding the second takes an explicit `confirmedNewProducts` argument — which means
   a human said so.
4. **CI rejects any `product-config/*` branch** touching a file other than
   `app/products.json`.
5. **A human merges.** Always.

Layer 4 exists because layer 1 is client-dependent. In Claude Desktop and claude.ai the
model has no file-writing tools, so "it cannot edit the config directly" is a guarantee.
In Claude Code it does have them, so there the CI path-guard is what holds the line.
Knowing which layer is load-bearing in which client is the honest version of the claim.

### Typo detection, and why edit distance is not enough

`ICICI_TL_1` and `ICICI_TL_09` are both one edit from `ICICI_TL_01`. The first is a
mistyping of an existing product; the second is a legitimate new one. Plain edit distance
cannot tell them apart, and getting it wrong means silently creating a duplicate product
instead of updating the real one — invisible until two near-identical products are on
sale.

So codes are split into family and sequence, and compared separately: same family and the
same *numeric* sequence spelled differently is a typo; same family and a different number
is a sibling. A different family within edit distance two is a typo.

## What surprised me while building it

- **The Skill drift tests caught a real gap on their first run.** They assert that every
  tool the server exposes is named in the Skill. `list_products` was not — the tools
  section was missing entirely. Documentation the model acts on goes stale in ways a
  reader does not notice, so it needs tests like anything else.
- **A product can be unchanged and still worth reporting.** The first version of the
  pull request body only listed products that changed, which swallowed exactly the
  blank-cell warning a reviewer most needs to see.
- **Ajv's default error text is useless to the person who filled in the sheet.** `must be
  equal to one of the allowed values` at path `allowed.1` became `12 is not supported
  (allowed: 5, 10, 15, 20, 25, 30, 35, 40)`. These messages get pasted back to a product
  owner; they should not read like a stack trace.
- **Desktop clients launch MCP servers with a minimal PATH.** A bare `gh` fails with
  ENOENT even though it works in a terminal, and the resulting error looks like a login
  problem rather than a PATH problem.
- **I logged the path secret on startup**, which put it in the hosting platform's log.
  Fixed to log a masked form. The blast radius stayed small only because of an earlier
  decision — a fine-grained token scoped to one repository that can only open pull
  requests a human must merge. That is the argument for scoping tokens tightly, made
  concrete.
- **Tools are deployable infrastructure; skills are per-account configuration.** The MCP
  server deploys once and every surface reaches it. The Skill does not travel the same
  way: in Claude Code it loads from the repo, on claude.ai it must be installed into the
  account. That asymmetry is a real operational cost worth knowing before promising a
  rollout to fifty product owners.

## Verification

85 automated tests, running with no network and no GitHub credentials:

| Area | Covers |
| --- | --- |
| `normalize` | Indian shorthand, separators, yes/no spellings, term lists, refusing what it cannot read |
| `validate` | Schema, inverted ranges, unsupported terms, unknown fields, typo detection |
| `eligibility` | Every reason code, inclusive boundaries, unconfigured parameters |
| `workbook` | Header order, unknown columns, blank cells, per-cell errors, spacer rows |
| `merge` | Merge policy, change ordering, no mutation, unchanged-but-noted |
| `mcp-server` | Live stdio round-trip; asserts no tool writes a file |
| `http` | Live HTTP round-trip; both front doors produce identical config |
| `skill` | The Skill cannot drift from the schema or the tool surface |

The Skill drift guards were themselves mutation-tested: adding a policy term to the
schema, or an undocumented eligibility parameter, fails the suite by name.

Three end-to-end runs are done by hand against a real client — the happy path, the
deliberately broken sheet, and a re-run to confirm idempotence. `fixtures/` carries a
workbook for each.

## What this is not

Deliberately out of scope, and what production would need:

- **OAuth.** claude.ai custom connectors expect it; this uses a secret URL path instead.
  What bounds the damage is the repository-scoped token, not the endpoint.
- **Authentication and RBAC** on who may propose a change for which product.
- **An audit trail** beyond git history — who approved what, and when, against which
  source document.
- **Effective dating.** Insurance rules apply from a date and vary by jurisdiction.
  Today a merge is immediate and global.
- **Regression replay.** Running historical applications through the old and new config
  and reporting the behavioural delta — "+412 rejections, of which 402 are smokers" —
  would catch what code review cannot.
- **Requirements that are not eligibility values.** Height limits, medical underwriting,
  occupation classes. The Skill is explicit that these need an engineering change and
  cannot come from a sheet.
- **PDF and free-form documents.** A controlled spreadsheet is nearly structured data.
  Prose has a materially lower accuracy ceiling and needs mandatory human review; it
  should be a separate, lower-trust tier rather than the same pipeline.
