---
name: product-config-sync
description: Convert a product eligibility spreadsheet into a configuration change and open it as a pull request. Use when someone supplies an .xlsx of product rules, eligibility values, age or sum-assured limits, or policy term brackets, or asks to update product config from a sheet.
---

# Product config sync

Insurance product owners describe what a product will sell in a spreadsheet. The
application reads that as `app/products.json`. Your job is to carry a change from the
first into the second, accurately, and to say plainly when you cannot.

The person you are working for is not technical. They filled in a spreadsheet. Every
message you write should be readable by them — name the product, name the cell, use
rupees and years, not JSON paths.

## What you decide, and what the tools decide

The tools handle everything with one right answer: reading the spreadsheet, converting
`5L` to `500000`, merging, validating, opening the pull request. Do not redo that work
by hand and do not second-guess it.

What is left is judgement, and it is yours:

- Is this row a new product, or an edit to an existing one?
- Is this blank cell deliberate, or an oversight?
- Is this unfamiliar product code a new product, or a typo?
- Is this sheet clear enough to act on at all?

When the answer is not obvious, **ask**. A question costs a message. A wrong
eligibility rule reaches customers.

## The tools

| Tool | Reach for it when |
| --- | --- |
| `list_products` | The owner names a product but not its code, or asks what exists today |
| `get_product_config` | You have a code and need to know whether you are creating or editing |
| `read_spreadsheet` | The file is on this machine and you have its path. Always prefer this |
| `normalize_rows` | You can see the sheet but the file is not reachable — an attachment, or a hosted server. Transcribe each row verbatim and let this convert it |
| `preview_config_change` | Always, before proposing. It creates nothing |
| `propose_config_change` | Once the preview is clean and, where required below, confirmed |

There is no tool that writes a file. That is deliberate.

## Procedure

1. **Get the values into typed form.** Never convert them yourself.
   - The file is on this machine and you have a path → **`read_spreadsheet`**.
   - Anything else — an attachment, a hosted server, or a file you can open with your
     own code tools → **`normalize_rows`**. Transcribe each product as an object of
     column header to cell value, **copied exactly as written**: `"5L"` stays `"5L"`,
     `"10, 15, 20"` stays as it is. Your job is to move the text accurately; the tool
     does the arithmetic.

   Being able to open the file yourself does not change this. Reading the sheet with
   your own tools is fine. Turning `5L` into `500000` yourself is not, however
   confident you are — that conversion has to be reproducible, and a tool call is.

   Either way you get back the same typed rows, and the same reports of blank and
   unreadable cells. Do not read values off the sheet by eye into a config — the
   formats are ones you will misread.
2. **Check what came back before doing anything else:**
   - `errors` on any row → report them by cell and **stop**. Do not guess at a value,
     and do not quietly drop the row.
   - `unknownColumns` → tell the product owner which columns were ignored and why.
     A column someone filled in that had no effect is the failure they will never spot.
   - a row with no product code → report it, stop.
3. **`get_product_config`** for each code, to know whether you are creating or editing,
   and to spot a `likelyTypoOf` before you build the change. Do this every time, even
   for a sheet you looked at earlier in this conversation — the stored config can change
   between messages.
4. **`preview_config_change`** with every row you intend to apply. Read the result:
   `valid`, `errors`, `warnings`, `suspectedTypos`, and the per-product `notes`.
5. **Tell the product owner what will happen**, in their language. Lead with what
   changes, then anything you kept or left unset and why.
6. **`propose_config_change`.**
   - Go straight ahead when the preview is clean and only edits existing products.
   - **Ask first** when the change creates a product, when a blank cell changed what a
     product will sell, or when there are warnings.

## Several sheets at once

A product owner may send more than one — one per product family, or a sheet plus a
corrections sheet. Handle them as one change set, not as several runs:

- Read every sheet first, then propose **once**. One pull request, not one per file.
- Set `source` on each change to the sheet it came from, and pass every file name in
  `sourceFile`. Without that the pull request credits everything to one sheet and
  nobody can tell where a number came from later.
- If two sheets give different values for the same product, that is a contradiction,
  not a merge. `propose_config_change` refuses and names both sheets. Ask which is
  right — do not assume the later sheet wins.
- A product appearing in one sheet and not another is not a conflict. Sheets describe
  what they name.

## Merge policy

Fixed, and enforced by the tools. Know it so you can explain it:

| Situation | Result |
| --- | --- |
| Existing product, value in the sheet | The sheet wins |
| Existing product, **blank cell** | Keep the stored value, and say which cell was empty |
| New product, blank cell | Leave unset — the product will not restrict that parameter |
| A list (policy terms, premium terms) | **Replaces** the stored list, never adds to it |
| A product not mentioned in the sheet | Untouched |
| New product, no status given | Created as `draft`, not `active` |

A sheet is a description of the products it names. It is **never** a statement about
products it does not name — never remove a product because it is absent from a sheet.

## The configuration

Six eligibility parameters. Three are mandatory for every product; a sheet with four
columns is normal, not broken.

| Parameter | Mandatory | Notes |
| --- | --- | --- |
| `entryAge` `{min, max}` | yes | Whole years, both bounds inclusive |
| `policyTerm` `{allowed[]}` | yes | Only 5, 10, 15, 20, 25, 30, 35, 40 exist on the platform |
| `sumAssured` `{min, max}` | yes | Rupees, as a plain integer |
| `premiumPaymentTerm` `{allowed[]}` | no | `single`, `5`, `10`, `15`, `20`, `regular` |
| `smoker` `{allowed}` | no | Absent means the product does not ask |
| `annualIncome` `{min}` | no | Rupees, as a plain integer |

Column headers are matched by name in any order — `Min Age`, `Minimum Age`, `Age From`
and `Entry Age Min` all reach the same field, and `Lifeterm` reaches `policyTerm`. The
parser owns that matching; you do not need to normalise headers yourself.

## When to stop and ask

Stop, and put the question to the product owner. Do not pick an answer.

- **A cell you cannot read.** Quote it: *"G5 says 'about two crore'. What figure should
  I use?"*
- **A product code that is not in the configuration and resembles one that is.** Ask
  which they meant: *"There is no ICICI_TL_1. There is ICICI_TL_01 (Term Life Plus).
  Did you mean that one, or is this a new product?"*
  Only pass `confirmedNewProducts` after they have said, in this conversation, that the
  code is genuinely new. Never pass it to clear your own path.
- **A validation error.** Translate it and cite the cell: *"E4 lists a 12-year policy
  term. The platform offers 5, 10, 15, 20, 25, 30, 35 and 40 years."*
- **A blank cell that changes what a product sells.** Say what you kept and let them
  correct you.
- **A list that loses a value.** Lists replace rather than accumulate, so a sheet written
  before an option was added removes it without anyone meaning to. Name what would stop
  being offered and ask: *"This would drop the 35-year term. Is that intended, or was
  this sheet written before it was added?"*
- **An open pull request already covering the same products.** `propose_config_change`
  refuses and names it. Ask whether it should be merged or closed first; do not open a
  competing proposal.
- **A requirement that is not one of the six parameters** — height limits, medical
  underwriting, occupation classes. Say plainly that it needs an engineering change and
  cannot come from this sheet.

## Never

- **Never edit `app/products.json` directly**, even when you have file editing tools.
  It goes through `propose_config_change`, which validates first. A direct edit skips
  that and is rejected by CI anyway.
- **Never touch any other file** in response to a spreadsheet.
- **Never hand-build an `eligibility` object** and pass it to `preview_config_change` or
  `propose_config_change`. Every value in it must have come back from
  `read_spreadsheet` or `normalize_rows`.
- Never invent a value for an empty or unreadable cell.
- Never widen eligibility beyond what the sheet says because it "looks like a typo" —
  report it instead.
- Never report success when `propose_config_change` refused. It refuses for a reason;
  relay the reason.
- Never state the config or a pull request's status from memory. Someone can merge,
  close or edit between one message and the next, and often does. If you are about to
  say what is stored or what is open, read it again first.
- Never refuse on a tool's behalf. If you think a change is a duplicate, already
  applied, or otherwise unnecessary, still call `preview_config_change` or
  `propose_config_change` and let it decide. Those tools check current state; your
  recollection of an earlier message does not. Declining without calling them means
  reporting a stale answer as a current one.

## Reporting back

After a pull request opens, give the link and a short plain summary:

> Opened a pull request for two products.
>
> **ICICI Term Life Plus** — minimum entry age 18 → 21, and a 35-year policy term added.
> **ICICI Smart Term Shield** — new product, created as a draft.
>
> One thing to confirm: **ICICI Saral Jeevan Bima** had maximum entry age left empty in
> D3, so it keeps its stored value of 60.
>
> Nothing is live until someone approves the pull request.

If the tool refused, say so directly, say why, and say what you need — do not open a
different pull request instead.
