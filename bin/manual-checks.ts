#!/usr/bin/env bun
/**
 * The third lane, as data: the checks only a person can make.
 *
 * CLAUDE.md has always said there are three lanes and that "some things are
 * verifiable in neither and must be driven by hand via `bun start`". That third
 * lane had no list, no record and no gate — so the touch work in 0.6.0 and
 * 0.7.0 was verified on a real iPhone by the owner, twice, and what was checked
 * each time exists only in a sentence in `reviews/AAR.md`. A manual check that
 * is not written down is re-invented every release, and silently shrinks.
 *
 * tosijs-ui 1.19.0 gave that lane a mechanism (`tosijs-checklist`): post a
 * list, every page the dev server serves shows a badge, the reader answers each
 * item 👍/👎 with a comment from whatever device they are holding — a phone
 * over the tunnel included — and `tosijs-checklist wait` exits 0/1/2 the way CI
 * does. So the list lives here, in source, and the answers come back as a
 * verdict rather than as a memory.
 *
 *   bun run checklist          # post it (needs `bun start` running to be seen)
 *   bun run checklist:status   # the answers so far
 *   bun run checklist:wait     # block until answered; exit 0 pass, 1 fail, 2 timeout
 *   bun bin/manual-checks.ts   # just print the JSON
 *
 * WHAT BELONGS HERE is the question worth guarding. Not "things that are hard
 * to test" — things no engine can answer: whether a 44px target is reachable
 * with a thumb, whether Arabic looks right, whether an icon is legible in dark
 * mode. Anything a browser can measure belongs in `browser-tests/`, and
 * anything happy-dom can see belongs in `bun test`. Every item below names the
 * reason it cannot be automated; if you cannot write that reason, the item is
 * in the wrong lane.
 */

/** A path on this dev site, or an http(s) URL. The panel offers to open it. */
interface Item {
  id: string
  text: string
  url?: string
  steps?: string[]
}

const EDITOR = '/tosijs-styled-editor/'
const RTL = '/right-to-left/'

/*
TOUCH. The reason this cannot be automated is not that touch events are hard to
synthesize — `browser-tests/` does synthesize them, and `selection.test.ts`
drives a whole touch drag. It is that the thing under test is a HAND: whether
the dot you meant to grab is the dot you grab, whether the lozenge covers the
words you are looking at, whether the keyboard arrives without the page jumping.
Every one of those passed in code while failing in the hand at least once.
*/
const touch: Item[] = [
  {
    id: 'touch-keyboard-no-zoom',
    text: 'Tap in the text: a caret appears and the keyboard comes up WITHOUT the page zooming in.',
    url: EDITOR,
    steps: [
      'Tap once in the middle of a paragraph.',
      'The keyboard should rise and the page should not scale.',
      'If the page zooms, the caret overlay has dropped below 16px: iOS Safari zooms on focus below that, which is why the caret part carries an explicit font-size.',
    ],
  },
  {
    id: 'touch-sticky-words',
    text: 'Drag a finger across two or three words: the selection snaps to whole words rather than to characters.',
    url: EDITOR,
    steps: [
      'Press inside a word and drag sideways without lifting.',
      'The ends should land on word boundaries.',
      'A fingertip has no character precision, so stickiness defaults to `touch` and is the only way a drag across a word selects that word. With a mouse it should NOT snap.',
    ],
  },
  {
    id: 'touch-handles-reachable',
    text: 'The two round dots — one above the start, one below the end — can each be grabbed and dragged with a thumb, and the one you drag is the one that moves.',
    url: EDITOR,
    steps: [
      'Select a few words by dragging.',
      'Drag the upper dot left, then the lower dot right.',
      'Each dot is 14px painted inside a 44px invisible hit box. If you keep catching the wrong one, or the text instead, the hit box is wrong — not the paint.',
    ],
  },
  {
    id: 'touch-lozenge-placement',
    text: 'The action lozenge (Cut/Copy/Paste…) does not cover the text you just selected.',
    url: EDITOR,
    steps: [
      'Select text near the top of the document, then near the bottom.',
      'The lozenge should move out of the way in both cases.',
      'Its vertical placement IS asserted in the browser lane now, but "out of the way" is a judgement about reading, not a number.',
    ],
  },
  {
    id: 'touch-untouched-is-clean',
    text: 'A freshly loaded editor shows no lozenge and no drag handles until you touch it.',
    url: EDITOR,
    steps: [
      'Reload the page and look before touching anything.',
      'This shipped broken once: the lozenge moved out of the doc element and lost the `display: none` its parent used to give it, so every editor painted a Cut/Copy/Paste bar over its own content until the first tap. Nothing caught it because nothing ever looks at an untouched editor.',
    ],
  },
  {
    id: 'touch-scroll-caret',
    text: 'Scroll the document with the caret placed: the caret stays on its character instead of staying put on screen.',
    url: EDITOR,
    steps: [
      'Tap to place the caret, then scroll the document.',
      'The caret overlay is positioned in viewport coordinates and is repainted from scroll, resize and a ResizeObserver. A stranded caret means one of those signals is not arriving.',
    ],
  },
]

/*
ARABIC. The browser lane measures this to a hundredth of a pixel and reports
0.00px, which is the right check and is not the same question. Shaping can be
numerically stable and still look wrong, and the lane's own first version
reported a 1058px shift that was an artifact both engines agreed on. A reader of
Arabic is the only instrument for "does this look like writing".
*/
const arabic: Item[] = [
  {
    id: 'rtl-selection-no-reflow',
    text: 'Select inside the Arabic paragraph: the line does not re-shape or jump, and the paragraphs below it do not move.',
    url: RTL,
    steps: [
      'Drag a selection across a few Arabic words, then release.',
      'The selection markers are real elements in the text, styled `display: contents` so they generate no box. With a box they grew the block by ~5px and shifted everything after it.',
    ],
  },
  {
    id: 'rtl-delete-stays-joined',
    text: 'Delete one character from the middle of an Arabic word: the word still reads as joined-up writing.',
    url: RTL,
    steps: [
      'Place the caret mid-word and press Backspace.',
      'WebKit does not shape across text-node boundaries, so this is the known-weakest case: measured up to 1px of movement on three glyphs. The question is whether it LOOKS broken, not whether it moved.',
    ],
  },
  {
    id: 'rtl-cursive-hit-testing',
    text: 'Tap directly on a letter inside an Arabic word: the caret lands on the letter you tapped (or an immediate neighbour), not several letters away.',
    url: RTL,
    steps: [
      'Tap several letters in a cursive cluster such as لا.',
      'Rects inside a ligature cluster overlap, so a point can genuinely be inside several at once; ties break on distance to the glyph centre. ~99% agreement was measured, with every disagreement an adjacent character — this is checking that the remaining 1% still feels right.',
    ],
  },
]

/*
APPEARANCE. Contrast is a perceptual threshold, and the one open board item here
(#1100) says these icons fail it. A 👎 with a comment is the only way that stays
true in the record rather than drifting into "probably fine".
*/
const appearance: Item[] = [
  {
    id: 'dark-mode-icons',
    text: 'In dark mode, every toolbar and menu icon is legible — board #1100 says they are not, so answer 👎 if that is still true.',
    url: EDITOR,
    steps: [
      'Switch the site to dark mode from the settings menu.',
      'Look at the toolbar icons and open each menu.',
    ],
  },
  {
    id: 'widgets-fit',
    text: 'The toolbar and menubar fit the width you are holding, without clipping or overlapping the document.',
    url: EDITOR,
    steps: [
      'Look at the editor in portrait on a phone.',
      'The host reflects `has-menubar`/`has-toolbar` from the slots, and the doc is sized from what is left.',
    ],
  },
]

const list = {
  title: `tosijs-styled-editor — manual checks`,
  sections: [
    { title: 'Touch, on a real phone', items: touch },
    { title: 'Arabic, by eye', items: arabic },
    { title: 'Appearance', items: appearance },
  ],
}

console.log(JSON.stringify(list, null, 2))
