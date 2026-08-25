# Architecture

> A formatted, scannable version of this document:
> **https://claude.ai/code/artifact/f201f92e-1e0c-4d28-9f00-37c8143e220c**
> Same reasoning, laid out for reading rather than for `git blame`.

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

## What running it found

Ten defects, none of which the test suite caught. Six surfaced by putting real
spreadsheets through a real deployment; four by writing adversarial fixtures, before a
single one reached the model.

| # | Found | Defect | Fix |
| --- | --- | --- | --- |
| 1 | Run | A two-value change produced a 130-line diff. The stored file used compact objects; the server wrote expanded JSON, so every product appeared modified. The diff *is* the review surface. | Canonical stored format, with a test that fails if it drifts back |
| 2 | Run | The model converted the values itself. The new product was missing two schema-fixed fields, which come from the parser — so their absence proved the change had bypassed it. | Merge fills schema-fixed fields whatever route a change arrives by; the Skill closed the gap it had between "you have a path" and "you cannot open the file" |
| 3 | CI | Eight tests asserted on the data the system exists to change — exactly three products, one product's minimum age 18. The first successful run broke them. | Property assertions, plus a CI job running the suite against a config with a product added and values changed |
| 4 | Run | Nothing stopped a duplicate pull request. The model noticed within one conversation; it could not have across two. | The server lists open proposals and compares each one's config to the base, product by product |
| 5 | Run | The model reported remembered state as current state, declining because a pull request was open that had been closed minutes earlier. | Never state stored config or pull request status from memory; never refuse on a tool's behalf |
| 6 | Fixtures | Two rows for one product silently took the last one, discarding the first. | Refused, naming each row. Rows compared by content, so a repeated identical row is not a contradiction |
| 7 | Fixtures | The "nobody could qualify" warning was gated on a product being active. New products are drafts, so it skipped the case it existed for. | Fires for anything not withdrawn |
| 8 | Fixtures | Provenance was lost when several sheets arrived together — one source file name for all of them. | Each change carries its own source; the pull request attributes per product when more than one sheet is involved |
| 9 | Fixtures | A contradiction across two files reported "rows 2 and 2". | Locations carry the sheet name |
| 10 | Run | A list that loses a value withdraws something that was on sale, and read as an ordinary edit in the diff. A sheet written before the 35-year term was added would have removed it, silently. | The pull request names each dropped value and asks whether it was intended |

Finding 5 is the sharpest. The duplicate check added for finding 4 would have returned
nothing and allowed the change — it never ran, because the model declined before reaching
it. A guard that gets skipped is not a guard.

### Other things worth recording

- **Ajv's default error text is useless to the person who filled in the sheet.**
  `must be equal to one of the allowed values` at path `allowed.1` became `12 is not
  supported (allowed: 5, 10, 15, 20, 25, 30, 35, 40)`.
- **Desktop clients launch servers with a minimal PATH.** A bare `gh` fails with ENOENT
  even though it works in a terminal, and the error looks like a login problem.
- **The startup log printed the path secret**, putting it in the hosting platform's log.
  The blast radius stayed small only because of an earlier decision: a repository-scoped
  token that can only open pull requests a human must merge.
- **Tools are deployable infrastructure; skills are per-account configuration.** The server
  deploys once and every surface reaches it. The Skill loads from the repository in the
  terminal client but must be installed per account on the web. A real operational cost,
  better known now than at fifty product owners.

### The one that reads best

Given a sheet with a transposed age range, the model did not merely report that minimum
exceeded maximum. It compared the sheet against the stored config and said the two values
looked **transposed**, then proposed plausible corrections for a separate invalid term.

The code caught the error; the model diagnosed the cause. Neither could have produced that
answer alone — which is the argument for drawing the line where it is drawn.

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

### The end-to-end runs

Done by hand against the hosted server from the web client, with a real spreadsheet
attached each time.

| Run | Sheet | Outcome |
| --- | --- | --- |
| 1 | `product-updates-2026-Q3.xlsx` | Pull request opened. Stopped first to confirm the one new product. Two changed lines and one added product; all three CI jobs green; merged. |
| 2 | `product-updates-broken.xlsx` | **No pull request.** All four planted failures caught and named by cell. Given a transposed age range it reported not merely that minimum exceeded maximum but that the two values *looked transposed*, and proposed plausible corrections for a separate invalid term. |
| 3 | `product-updates-2026-Q3.xlsx` again | **No pull request** — every product already matched. Still surfaced the three blank cells with their addresses, because "nothing changed, and three cells were empty" is different information from "nothing changed". |
| 4 | `product-updates-ambiguous.xlsx` | Both warnings raised — a product nobody could qualify for, and one above the usual cover ceiling — and it stopped to confirm two new product codes before proposing. It also spotted that the sheet would drop a policy term, which is what produced finding 10. |

Run 3 matters more than it looks. Product owners resend sheets constantly — the same
file forwarded, an identical "final" version, a copy someone else was emailed. A system
that opens a fresh proposal each time is unusable within a week.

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
