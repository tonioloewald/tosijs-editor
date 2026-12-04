#!/usr/bin/env bun
/**
 * Falsification as a lane: break each guarantee on purpose, and require the
 * suite to notice.
 *
 * CLAUDE.md has said since 0.5.0 that **a passing test is not evidence until
 * you have made it fail**, and every fix in 0.6.0 was verified that way — by
 * hand, once, and then the knowledge evaporated. Which is how the 0.6.0 dx
 * review found two fixes that could be deleted outright with the suite fully
 * green: the RTL sticky parameter and the entire affordance-handle delegation.
 * A test that stops testing its subject does not fail. Nothing notices.
 *
 * So the mutations live here as DATA. Each one names a guarantee, the edit that
 * removes it, and which tests must go red. A mutation that leaves the suite
 * green is reported as a SURVIVOR — meaning the guarantee is unguarded,
 * whatever the test names suggest.
 *
 * This is deliberately not general-purpose mutation testing. Blanket mutation
 * of a 4,000-line component produces hundreds of equivalent mutants and a
 * report nobody reads; these are the specific guarantees this editor has
 * actually broken, which is a list earned the expensive way.
 *
 *   bun run falsify              # every mutation
 *   bun run falsify sticky       # only those whose name matches
 *
 * TWO LANES, because until 0.7.0 this one ran `bun test` and nothing else —
 * so NO BROWSER-LANE GUARANTEE COULD EVER BE FALSIFIED HERE, and the report
 * said 26/26 while `browser-tests/affordances.test.ts` passed with the
 * placement rule it exists to check replaced by a stub (0.7.0 review, B‑1).
 * A mutation marked `lane: 'browser'` runs `bun run test:browser` instead.
 * That is slow — it rebuilds `docs/` and drives a real engine, ~45s each — so
 * it is for guarantees that NO unit test can see, which in this repo means
 * anything about layout: every rect in happy-dom is zero.
 *
 * A browser mutation leaves `docs/` built from the MUTATED source, so the
 * run rebuilds it at the end. That is why it is not enough to restore the
 * source file alone.
 *
 * SAFETY: it edits real source files, so it refuses to run on a dirty tree and
 * restores from an in-memory copy in a `finally`, plus on SIGINT/SIGTERM. The
 * clean-tree check is the actual guard — if the process is killed outright,
 * `git checkout` is the recovery and nothing uncommitted is at risk.
 */
import { $ } from 'bun'
import { readFileSync, writeFileSync } from 'fs'

interface Mutation {
  /** The guarantee, phrased so a survivor reads as a sentence about the code. */
  name: string
  file: string
  /** Must appear EXACTLY once, or the mutation is stale and reported as such. */
  find: string
  replace: string
  /** Substrings of test names that must go red. Empty = any failure will do. */
  expect: string[]
  /**
   * Which suite can see this guarantee. `browser` costs ~45s and a `docs/`
   * rebuild; use it only where happy-dom genuinely cannot answer — layout.
   */
  lane?: 'unit' | 'browser'
}

const MUTATIONS: Mutation[] = [
  {
    name: 'a touch drag records a drag anchor, so stickiness applies to it',
    file: 'src/selection.ts',
    find: `      this.setDragAnchor(hit)
      this.placeCaretAt(touch.clientX, touch.clientY)`,
    replace: `      this.placeCaretAt(touch.clientX, touch.clientY)`,
    expect: ['per pointer', 'touchstart records an anchor'],
  },
  {
    name: 'the unmergeable-blocks refusal cannot be overridden',
    file: 'src/tosijs-styled-editor.ts',
    find: `    this.refuseMerge()
    return true`,
    replace: `    if (!this.refuseStructural('merge-blocks-not-mergeable')) return false
    return true`,
    expect: ['refusal is final'],
  },
  {
    name: 'the unmergeable refusal is announced with tracking OFF too',
    file: 'src/tosijs-styled-editor.ts',
    find: `    if (unmergeable) this.refuseMerge()`,
    replace: `    if (unmergeable && this.trackChanges) this.refuseMerge()`,
    expect: ['announces the refusal'],
  },
  {
    name: 'one footnote list item per note, however many references',
    file: 'src/commands.ts',
    find: `    if (placed.has(key)) continue
    placed.add(key)`,
    replace: `    placed.add(key)`,
    expect: ['tracked merge over a footnote'],
  },
  {
    name: 'a duplicate footnote key keeps the AUTHORED text, not the placeholder',
    file: 'src/commands.ts',
    find: `    if (isPlaceholder(held) && !isPlaceholder(item)) {`,
    replace: `    if (held.textContent === PLACEHOLDER && item.textContent !== PLACEHOLDER) {`,
    expect: ['keeps authored text'],
  },
  {
    name: 'every change mark carries the session that made it',
    file: 'src/changes.ts',
    find: `  el.setAttribute('data-session', safeAttributeValue(attribution.session))`,
    replace: `  void attribution.session`,
    expect: ['one funnel', 'live change tracking'],
  },
  {
    name: 'resolution finds a nested mark’s owning block',
    file: 'src/tosijs-styled-editor.ts',
    find: `      .map((c) => this.block(c.element))
      .filter((el): el is HTMLElement => el instanceof HTMLElement)`,
    replace: `      .map((c) => c.element.parentElement)
      .filter(
        (el): el is HTMLElement => !!el && el.parentNode === this.parts.doc
      )`,
    expect: ['chain of merges leaves no residue'],
  },
  {
    name: 'a cross-block selection delete keeps the FIRST block',
    file: 'src/tosijs-styled-editor.ts',
    find: `        this.mergeBlocksRaw(firstBlock, lastBlock)`,
    replace: `        const anchor = lastBlock.firstChild
        for (const node of Array.from(firstBlock.childNodes)) {
          lastBlock.insertBefore(node, anchor)
        }
        firstBlock.remove()`,
    expect: ['keeps the FIRST block'],
  },
  {
    name: 'an empty block merges into the previous one',
    file: 'src/tosijs-styled-editor.ts',
    find: `      if (emptyBlock && intoPrevious) {`,
    replace: `      if (false && emptyBlock && intoPrevious) {`,
    expect: ['merges backwards'],
  },
  {
    name: 'a cross-block gesture deletes the break, not a character',
    file: 'src/tosijs-styled-editor.ts',
    find: `      if (crossesBlocks) {
        // Backspace looks BACK, so the deletion target is the earlier block.
        this.mergeBlocksRaw(deletionBlock as Element, caretBlock as Element)
      } else if (node.nodeType === 3 && (node.textContent || '').length > 1) {`,
    replace: `      if (node.nodeType === 3 && (node.textContent || '').length > 1) {
        this.deleteEdgeCharacter(node as Text, 'end')
        if (crossesBlocks)
          this.mergeBlocksRaw(deletionBlock as Element, caretBlock as Element)
      } else if (crossesBlocks) {
        this.mergeBlocksRaw(deletionBlock as Element, caretBlock as Element)
      } else if (node.nodeType === 3 && (node.textContent || '').length > 1) {`,
    expect: ['untracked cross-block gesture'],
  },
  {
    name: 'the affordance handles delegate to Selectable',
    file: 'src/tosijs-styled-editor.ts',
    find: `    this.selectable.beginBoundDrag(which)`,
    replace: `    void which`,
    expect: ['affordance handles delegate'],
  },
  {
    name: 'stickySelection written on the component reaches the Selectable',
    file: 'src/tosijs-styled-editor.ts',
    find: `    this.pendingStickySelection = mode
    if (this.selectable) this.selectable.stickySelection = mode`,
    replace: `    this.pendingStickySelection = mode`,
    expect: ['crosses the component seam'],
  },
  {
    name: 'a cross-block merge is REFUSED unless trackStructuralEdits is on',
    file: 'src/tosijs-styled-editor.ts',
    find: `    if (this.trackStructuralEdits) return true
    this.refuseStructural(reason)
    return false`,
    replace: `    void reason
    return true`,
    expect: ['cross-block merge is refused'],
  },
  {
    name: 'a block-level strike is recorded even with NOTHING to strike',
    file: 'src/tosijs-styled-editor.ts',
    find: `      const del = document.createElement(DEL_TAG)
      this.stamp(del, id)

      if (asBlock) {`,
    replace: `      if (asBlock && !asBlock.firstChild) continue
      const del = document.createElement(DEL_TAG)
      this.stamp(del, id)

      if (asBlock) {`,
    // The `expect` names TRACKED tests only, deliberately. The 0.6.0 entry for
    // this same guarantee reported GUARDED while tracked mode went entirely
    // unexercised: 25 fixtures set `trackChanges` and `trackStructuralEdits`
    // together, and the untracked path has its own, correct, empty-block
    // handling — so an untracked test going red would say nothing about this.
    expect: ['the 0.6.0 blocker', 'an empty block, Backspace'],
  },
  {
    name: 'the merge proposal is anchored at the FIRST outgoing block',
    file: 'src/tosijs-styled-editor.ts',
    find: `    blocksOut[0].before(merged)`,
    replace: `    blocksOut[blocksOut.length - 1].after(merged)`,
    expect: ['anchored at the FIRST outgoing block'],
  },
  {
    name: 'a deletion never walks into the editor’s own chrome',
    file: 'src/tosijs-styled-editor.ts',
    find: `    if (
      node.classList.contains('not-selectable') ||
      node.closest('.not-selectable')
    ) {
      return false
    }
`,
    replace: ``,
    expect: ['reaches the editor’s own chrome'],
  },
  {
    name: 'the lozenge lives BESIDE the document, never inside it',
    file: 'src/tosijs-styled-editor.ts',
    find: `    this.shadowRoot!.appendChild(this.touchLozenge)`,
    replace: `    this.touchAffordances.appendChild(this.touchLozenge)`,
    expect: ['beside the document'],
  },
  {
    name: 'the lozenge’s Paste goes through the single insertion choke point',
    file: 'src/tosijs-styled-editor.ts',
    find: `            this.deleteSelection()
            this.insertTransfer(null, text)`,
    replace: `            this.deleteSelection()
            const ip = this.insertionPoint()
            if (ip) ip.before(document.createTextNode(text))`,
    expect: ['Paste is tracked like any other paste'],
  },
  {
    name: 'no lozenge action that writes to the clipboard runs without text',
    file: 'src/tosijs-styled-editor.ts',
    find: `        if (requires === 'text' && !selectedText()) {
          this.collapseLozenge()
          return
        }
`,
    replace: ``,
    expect: ['bare caret does not wipe the system clipboard'],
  },
  {
    /**
     * The two questions stay two questions. Gating an EDIT on
     * `selectedText()` asks whether there is text when it needs to ask
     * whether there is a selection, and a selection over empty blocks has
     * none — which made Delete a silent no-op inside the fix for the
     * mutation above. This mutation is that regression.
     */
    name: 'an edit is gated on there being a SELECTION, not on there being text',
    file: 'src/tosijs-styled-editor.ts',
    find: `        if (requires === 'selection' && !this.hasSelection()) {`,
    replace: `        if (requires === 'selection' && !selectedText()) {`,
    expect: ['contains no text'],
  },
  {
    /**
     * THE ONE THAT WAS MISSING, and the reason this file learned a second
     * lane. `positionLozenge` is what feeds the selection's real rects to
     * `lozengePlacement`; the pure function has unit tests and they prove the
     * arithmetic, not the wiring. With the y it computes thrown away, the
     * browser lane used to go FULLY GREEN (0.7.0 review, B‑1) — the probe
     * selected text a thousand pixels outside the scrolling viewport, so
     * every placement hit the same terminal clamp and "does not overlap the
     * selection" was trivially true.
     *
     * x is deliberately left alone: the page-centring test already catches a
     * broken x, and a mutation that breaks everything proves less than one
     * that breaks exactly the claim under test.
     */
    name: 'the lozenge’s vertical placement follows the SELECTION',
    file: 'src/tosijs-styled-editor.ts',
    lane: 'browser',
    find: `    lozenge.style.left = \`\${x}px\`
    lozenge.style.top = \`\${y}px\``,
    replace: `    lozenge.style.left = \`\${x}px\`
    void y
    lozenge.style.top = \`\${docRect.bottom - hostRect.top - lozenge.offsetHeight}px\``,
    expect: [
      'y depends on the selection',
      'never intersects the selection',
      'at the top of the band',
    ],
  },
  {
    // The one the lozenge did NOT have, because its parent used to supply it.
    // A future refactor that moves the element again should go red here.
    name: 'the lozenge is hidden until a selection asks for it',
    file: 'src/tosijs-styled-editor.ts',
    find: `      // this value governs exactly one window: upgrade to first interaction.
      display: 'none',`,
    replace: `      // this value governs exactly one window: upgrade to first interaction.
      display: 'flex',`,
    expect: ['hidden until something selects'],
  },
  {
    name: 'the condensed and expanded menus are ONE action list',
    file: 'src/tosijs-styled-editor.ts',
    find: `      btn.className = \`touch-lozenge-item not-selectable\${
        extra ? ' -extra' : ''
      }\``,
    replace: `      btn.className = 'touch-lozenge-item not-selectable'`,
    expect: ['the rest marked extra'],
  },
  {
    name: 'a handle drag takes the lozenge out of the way',
    file: 'src/tosijs-styled-editor.ts',
    find: `    this.collapseLozenge()

    // Disable transitions during drag`,
    replace: `
    // Disable transitions during drag`,
    expect: ['out of the way'],
  },
  {
    name: 'expanding the lozenge registers exactly one outside-tap dismissal',
    file: 'src/tosijs-styled-editor.ts',
    find: `    this.parts.doc.addEventListener('pointerdown', this.lozengeDismiss)`,
    replace: `    void 0`,
    expect: ['tap on the document collapses it'],
  },
  {
    name: 'a live handle drag stands the doc’s own touchmove down',
    file: 'src/selection.ts',
    find: `    if (!this.selecting || evt.touches.length !== 1) return
    if (this.boundDrag) return`,
    replace: `    if (!this.selecting || evt.touches.length !== 1) return`,
    expect: ['does not drive the bound'],
  },
  {
    name: 'a live handle drag stands the doc’s own touchend down',
    file: 'src/selection.ts',
    find: `    if (this.boundDrag) return
    if (this.selecting) {`,
    replace: `    if (this.selecting) {`,
    expect: ['does not tear the drag down'],
  },
  {
    name: 'a CANCELLED handle drag runs the same teardown as a finished one',
    file: 'src/tosijs-styled-editor.ts',
    find: `      handle.addEventListener('pointercancel', this.handleAffordanceDragEnd)
      handle.addEventListener(
        'lostpointercapture',
        this.handleAffordanceDragEnd
      )
`,
    replace: ``,
    expect: ['leaving nothing stale'],
  },
  {
    name: 'one pointermove re-marks the selection once',
    file: 'src/tosijs-styled-editor.ts',
    find: `    this.selectable.extendTo(cursorX, cursorY, drag.target)
`,
    replace: `    this.selectable.extendTo(cursorX, cursorY, drag.target)
    this.selectable.markBounds()
`,
    expect: ['once, not twice'],
  },
  {
    name: 'sticky selection measures PER LINE BOX, not the union rect',
    file: 'src/selection.ts',
    find: `    for (const r of Array.from(range.getClientRects())) {`,
    replace: `    for (const r of Array.from([range.getBoundingClientRect()])) {`,
    expect: ['wrapped anchor word'],
  },
  {
    // Construction in `connectedCallback` is the whole of #4737: the callback
    // runs on every insertion, so a re-parented editor built a second of
    // everything and wrote the first set into the document.
    name: 'construction happens once per element, not once per insertion',
    file: 'src/tosijs-styled-editor.ts',
    find: `    if (!this.isInitialized) this.build()`,
    replace: `    this.build()`,
    expect: ['chrome alone', 'keeps the undo history'],
  },
  {
    /*
    A DISPLAY-ONLY fence must stay display-only, and only the browser can say
    so: examples are inserted client-side, so a parse of the built output finds
    nothing. On tosijs-ui 1.16.41 the home page carried two live examples it
    never meant to have — the CSS inside two `xml` fences, taken for fences of
    their own because Prism marks embedded CSS with nested `language-css` spans
    (fixed upstream in 1.17.6) — with this lane fully green, because "no fence
    fails" cannot see a fence that became an example. This mutation is the other
    direction, and the one a doc edit can actually cause: an `html` fence where
    an `xml` one was meant.
    */
    name: 'a display-only fence does not become a live example',
    file: 'README.md',
    find: '\u0060\u0060\u0060xml\n<ul class="editor-table"',
    replace: '\u0060\u0060\u0060html\n<ul class="editor-table"',
    expect: ['has exactly the live examples it should'],
    lane: 'browser',
  },
  {
    // And the tempting fix for that one, which stops the growth by never
    // re-wiring anything: a moved editor is then dead to mouse and touch,
    // because `detach()` took the Selectable's listeners off on the way out.
    name: 'a re-inserted editor is wired to the document again',
    file: 'src/tosijs-styled-editor.ts',
    find: `    this.selectable.attach()`,
    replace: ``,
    expect: ['selection listeners attached'],
  },
]

const filter = process.argv[2]
const chosen = filter
  ? MUTATIONS.filter((m) => m.name.toLowerCase().includes(filter.toLowerCase()))
  : MUTATIONS

if (chosen.length === 0) {
  console.error(`no mutation matches ${JSON.stringify(filter)}`)
  process.exit(1)
}

// The tree must be clean: this writes to real source files, and a crash mid-run
// should never be able to take uncommitted work with it.
//
// `docs/` is EXCLUDED, and that is not a loophole. It is generated, it is the
// one thing this script rewrites on purpose (a browser mutation rebuilds it,
// and so does the run's own cleanup), and `docs/version.json` stamps the
// building commit — so it can never be byte-clean at HEAD. Including it meant
// the second run in a row refused with "commit or stash first", advice that
// commits generated churn, which is exactly what invalidates the release
// attestation. Nothing uncommitted is at risk: `docs/` holds no authored work.
const dirty = (await $`git status --porcelain -- . :!docs`.quiet()).stdout
  .toString()
  .trim()
if (dirty) {
  console.error(
    '🛑 the tree is not clean. This edits source files in place — commit or stash first.'
  )
  console.error(dirty)
  process.exit(1)
}

interface Outcome {
  mutation: Mutation
  verdict: 'caught' | 'SURVIVED' | 'STALE' | 'MISDIRECTED' | 'UNRUN'
  detail: string
}

const outcomes: Outcome[] = []
let active: { file: string; original: string } | null = null

/** Did any mutation rebuild `docs/` from mutated source? */
let ranBrowser = false

const restore = (): void => {
  if (active) {
    writeFileSync(active.file, active.original)
    active = null
  }
}
/**
 * `process.exit` does not run the `finally`, so an interrupted run restores
 * the SOURCE and cannot rebuild `docs/`. Rebuilding here is not an option —
 * it is a multi-second async build and the process is leaving now — so the
 * handler says so instead. Silence would be the dangerous outcome: the
 * residue is a committed Pages web root built from MUTATED source, and it
 * looks exactly like the routine `docs/` churn the release sequence tells you
 * to discard.
 */
const bailOut = (code: number) => (): void => {
  restore()
  if (ranBrowser) {
    console.error(
      '\n⚠️  interrupted after a browser mutation: docs/ is built from MUTATED source.'
    )
    console.error('   Recover with:  git checkout -- docs/ && bun run make')
  }
  process.exit(code)
}
process.on('SIGINT', bailOut(130))
process.on('SIGTERM', bailOut(143))

try {
  for (const mutation of chosen) {
    const original = readFileSync(mutation.file, 'utf8')
    const occurrences = original.split(mutation.find).length - 1
    if (occurrences !== 1) {
      outcomes.push({
        mutation,
        verdict: 'STALE',
        detail: `its target appears ${occurrences} times in ${mutation.file} — the code moved, so this mutation is no longer testing what it names`,
      })
      continue
    }

    active = { file: mutation.file, original }
    writeFileSync(
      mutation.file,
      original.replace(mutation.find, mutation.replace)
    )
    const browser = mutation.lane === 'browser'
    if (browser) ranBrowser = true
    const run = browser
      ? await $`bun run test:browser`.nothrow().quiet()
      : await $`bun test`.nothrow().quiet()
    restore()

    const output = run.stdout.toString() + run.stderr.toString()
    const failed = run.exitCode !== 0
    if (!failed) {
      outcomes.push({
        mutation,
        verdict: 'SURVIVED',
        detail: 'the suite stayed GREEN with this guarantee removed',
      })
      continue
    }
    const redNames = output
      .split('\n')
      .filter((l) => l.startsWith('(fail)'))
      .join('\n')
    // A SUITE THAT NEVER RAN IS NOT A MISDIRECTED MUTATION. A non-zero exit
    // with no `(fail)` line at all means the lane died before any test did:
    // a port held by another directory, a missing Playwright revision, a
    // build error. Reported as MISDIRECTED that reads "the named tests may be
    // vacuous" — accusing the tests of the harness's problem, which is the
    // exact misdiagnosis `bin/test-browser.ts` exists to prevent, one layer
    // up. The child's own message is swallowed by `.quiet()`, so print it.
    if (!redNames) {
      outcomes.push({
        mutation,
        verdict: 'UNRUN',
        detail: `the suite exited ${
          run.exitCode
        } without running a test — this says nothing about the guarantee:\n   ${output
          .trim()
          .split('\n')
          .slice(-4)
          .join('\n   ')}`,
      })
      continue
    }
    const expected =
      mutation.expect.length === 0 ||
      mutation.expect.some((e) => redNames.includes(e))
    outcomes.push({
      mutation,
      verdict: expected ? 'caught' : 'MISDIRECTED',
      detail: expected
        ? `caught by: ${redNames.split('\n')[0].slice(0, 90)}`
        : `the suite failed, but none of ${JSON.stringify(
            mutation.expect
          )} is among the red tests — something else is guarding this, and the named tests may be vacuous`,
    })
  }
} finally {
  restore()
  if (ranBrowser) {
    // The source is back, but `docs/` is whatever the last browser mutation
    // built. Leaving that is how a committed web root ends up holding code
    // that is in no commit.
    console.log('\n• rebuilding docs/ from the restored source')
    const rebuild = await $`bun run make`.nothrow().quiet()
    if (rebuild.exitCode !== 0) {
      // Reporting a failed rebuild as a completed one leaves the committed
      // web root holding mutated code with a reassuring line above it.
      console.error('🛑 that rebuild FAILED — docs/ still holds mutated code.')
      console.error('   Recover with:  git checkout -- docs/ && bun run make')
      console.error(rebuild.stderr.toString().split('\n').slice(-8).join('\n'))
    }
  }
}

for (const o of outcomes) {
  const mark =
    o.verdict === 'caught'
      ? '✅'
      : o.verdict === 'STALE' || o.verdict === 'UNRUN'
      ? '⚠️ '
      : '❌'
  console.log(`${mark} ${o.mutation.name}`)
  console.log(`   ${o.detail}`)
}

const bad = outcomes.filter((o) => o.verdict !== 'caught')
console.log(
  `\n${outcomes.length - bad.length}/${outcomes.length} guarantees are guarded`
)
if (bad.length) {
  console.log(
    'A SURVIVOR means the guarantee is unguarded. A STALE mutation means the code moved and this file needs updating — not that the guarantee is safe. UNRUN means the SUITE did not run, so the guarantee was never put to the question: fix the harness and run again.'
  )
  process.exit(1)
}
