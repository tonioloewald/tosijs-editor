/*#
# `<tosijs-styled-editor>`

`<tosijs-styled-editor>` is a rich text editor web component that **does not use**
`contentEditable`, `execCommand`, or browser selection/range APIs.

Instead, it manages selection and editing entirely through DOM manipulation,
giving full control over editing behavior.

## Usage

```html
<tosijs-styled-editor widgets="default" localized>
  <p>Edit this text! Use the 🌐 menu to switch the interface to Suomi.</p>
  <p>It supports <b>bold</b>, <i>italic</i>, and more.</p>
</tosijs-styled-editor>
```
```css
tosijs-styled-editor {
  --editor-ink: #27488c;
}
```
```test
// Runs in a real browser against the example above. That matters here: click
// position is resolved by measuring character spans with getBoundingClientRect,
// and happy-dom has no layout — every rect is zero — so a unit test can only
// assert against stubbed geometry. Both bugs below shipped past a green suite.
const editor = await waitFor('tosijs-styled-editor')
const doc = editor.parts.doc
const paragraph = doc.querySelector('p')

function clickAt(x, y, detail = 1) {
  for (const type of ['mousemove', 'mousedown', 'mouseup']) {
    paragraph.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, detail })
    )
  }
}

test('click position is resolved from real layout', async () => {
  // One test: both steps drive the same editor, and test() bodies run concurrently.
  const box = paragraph.getBoundingClientRect()

  // Clicking the dead space right of a line puts the caret at the END of it.
  clickAt(box.right + 200, box.top + box.height / 2)
  const caret = doc.querySelector('.sel-end')
  expect(caret).not.toBe(null)
  const rest = document.createRange()
  rest.setStartAfter(caret)
  rest.setEnd(paragraph, paragraph.childNodes.length)
  expect(rest.toString().replace(/\s+/g, '')).toBe('')

  // Double-click selects a word and leaves the caret at the end of it.
  // Assert the BEHAVIOUR (what text is selected), not the element count: word
  // selection used to spanify, so a word was many `.selected` char spans and
  // `length > 1` held incidentally. It is now one wrapper span, and that
  // assertion went red while the feature was perfectly correct.
  clickAt(box.left + 12, box.top + box.height / 2)
  clickAt(box.left + 12, box.top + box.height / 2, 2)
  const selected = [...doc.querySelectorAll('.selected')]
  const selectedText = selected.map((el) => el.textContent).join('')
  expect(selectedText.length).toBeGreaterThan(0)
  // a word, not a fragment of one and not the whole line
  expect(/^\S+$/.test(selectedText.trim())).toBe(true)
  expect(paragraph.textContent.includes(selectedText.trim())).toBe(true)
  // and nothing is spanified any more — measurement must not rewrite the doc
  expect(doc.querySelectorAll('.spanified, .spanified-word').length).toBe(0)
  const held = doc.querySelector('.sel-end')
  const stranded = selected.filter(
    (el) => held.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING
  )
  expect(stranded.length).toBe(0)
})
```

## How It Works

The editor uses three layers:

1. **DOM utilities** — leaf-node traversal (every operation works with text nodes)
2. **Selection** — custom selection, hit-tested by MEASURING with Ranges rather
   than by rewriting the document
3. **Commands** — extensible command system for formatting

The caret and selection edges are painted in the shadow root, positioned from a
collapsed Range beside the bound markers. The markers themselves are spans
styled `display: contents`, so they generate no box and cannot disturb the line
they sit in. The mobile keyboard is raised by the caret OVERLAY, which is an
`<input part="caret">` in the shadow root and is the selection's focus target —
it sits outside the text flow, so it raises a keyboard without breaking shaping.

## Commands

Commands are invoked via `doCommand(commandString)`:

- `setText font-weight bold` — style selected characters
- `setBlockType h1` — change block type
- `setBlocks text-align center` — style selected blocks
- `updateUndo undo` / `updateUndo redo` — undo/redo

Multiple commands can be chained with semicolons:
`setText font-weight bold; setText font-style italic`
*/

import {
  Component as WebComponent,
  ElementCreator,
  PartsMap,
  elements,
  type TosiStyleSheet,
} from 'tosijs'
import { icons } from 'tosijs-ui/icons'
import { Selectable, spanify } from './selection'
import {
  commands,
  executeCommand,
  runCommand,
  type Command,
  type EditableContext,
} from './commands'
import {
  nextLeafNode,
  previousLeafNode,
  leafNodes,
  topSingleParentAncestor,
  caretGeometryAt,
  sanitizeInPlace,
  isSafeNavigationUrl,
  blockIsEmpty,
} from './dom-utils'
import { defineFootnote } from './footnote'
import {
  acceptChange,
  applyRevision,
  changesIn,
  defineChanges,
  rejectChange,
  DEL_TAG,
  INS_TAG,
  type ChangeAuthor,
  type TrackedChange,
  changeId,
  unwrap,
  BLOCK_DELETE_ATTR,
  BLOCK_INSERT_ATTR,
  stampMark,
} from './changes'
import {
  checkSpelling as runSpellCheck,
  isProseText,
  clearMisspellings,
  defineMisspelling,
  MISSPELLING_TAG,
  type SpellChecker,
  type SpellingError,
} from './spelling'
import {
  defaultToolbar,
  minimalToolbar,
  defaultMenubar,
  localePickerWidget,
} from './toolbar'
import {
  cellOf,
  tableOf,
  nextCell,
  prevCell,
  cellBelow,
  cellAbove,
  getColumnCount,
  setColumnWidths,
  getCellsInRow,
  rowOfCell,
  colOfCell,
  createCell,
} from './table-utils'

const { slot, div } = elements

/** Characters with strong RTL directionality (Hebrew, Arabic, Syriac, Thaana, NKo…) */
const RTL_STRONG = /[\u0591-\u07FF\u08A0-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/
/** Characters with strong LTR directionality (Latin, Greek, Cyrillic…) */
const LTR_STRONG = /[A-Za-z\u00C0-\u024F\u0370-\u04FF]/

/** The bidi direction a character forces, or null when it is neutral */
function strongDirection(text: string): 'ltr' | 'rtl' | null {
  if (RTL_STRONG.test(text)) return 'rtl'
  if (LTR_STRONG.test(text)) return 'ltr'
  return null
}

/**
 * What a deletion gesture is allowed to consume.
 *
 * **`.not-selectable` is the load-bearing clause, and it was missing.** A
 * deletion cannot eat something the user cannot select — that rule is already
 * applied by `Selectable`'s mouse and touch handlers and by `siblingBlock`,
 * which was extracted precisely because a naive sibling walk found UI furniture.
 * This was the fourth site, and the one nobody had applied it to.
 *
 * The consequence, reachable in shipped 0.6.0 with no configuration and
 * tracking OFF: the affordance container is a SIBLING of every block, so a
 * forward Delete at the end of the last block walked out of the paragraph into
 * it, `block()` answered the container, `crossesBlocks` was true, and
 * `mergeBlocksRaw` moved the touch handles into the paragraph. `docHTML`
 * detaches the CONTAINER, so handles moved out of it are no longer covered —
 * and `editor.value` came back as
 * `<p>hello<div class="touch-affordance …"></div>…</p>`. That value is the form
 * value, the undo snapshot and whatever the host persists.
 *
 * Same family as `siblingBlock`'s own origin story and as #3091: one rule, a
 * walk that does not know about it, and nothing that makes the divergence fail.
 */
function deletableFilter(node: Node): boolean {
  if (node instanceof Element) {
    if (
      node.classList.contains('not-selectable') ||
      node.closest('.not-selectable')
    ) {
      return false
    }
    return (
      !node.classList.contains('sel-start') &&
      !node.classList.contains('sel-end')
    )
  }
  // A text node inside chrome is chrome. `closest` needs an element, so this
  // asks the parent — and asking at all matters, because the walk descends to
  // LEAVES: an element filter alone still hands back the text inside a widget.
  if (node.nodeType === 3) {
    if ((node as Text).parentElement?.closest('.not-selectable')) return false
    return node.textContent !== ''
  }
  return true
}

interface EditableParts extends PartsMap {
  menubar: HTMLElement
  toolbar: HTMLElement
  doc: HTMLElement
  caret: HTMLElement
  edgeStart: HTMLElement
  edgeEnd: HTMLElement
}

/**
 * Blocks this editor authors, and the only ones a merge will build.
 *
 * An ALLOWLIST, because the denylist version (`ul|ol|dl|table`) was wrong for
 * everything nobody thought of — and one of those was `<script>`. Three
 * defects die with this one predicate: a merged `<script src>` rebuilt as a
 * LIVE element, a merge into a void `<hr>` whose children then vanish from
 * `value` on serialization, and the original invalid-DOM cases. A predicate
 * that decides what to BUILD must fail toward building nothing.
 */
const MERGEABLE_BLOCKS = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'figure',
  'figcaption',
  'address',
  'section',
  'article',
  'aside',
  'main',
  'header',
  'footer',
])

/**
 * The HIT TARGET of a selection handle, in px — the invisible box a finger
 * aims at. 44px is Apple's own minimum, and it stays 44 however small the
 * painted dot gets.
 *
 * Split from the painted size deliberately. It used to be one `AFFORDANCE_SIZE`
 * meaning both, so the handles were visually as large as their hit area and
 * therefore covered the text they were bracketing. iOS paints a small dot
 * inside a generous hit box; that split is the thing worth copying, and it
 * cannot be expressed with one constant.
 *
 * Referenced by the CSS that sizes them AND by the maths that places them —
 * they were two independent 44s once, and the placement maths is where that
 * drifts silently.
 */
export const AFFORDANCE_HIT = 44

/**
 * The PAINTED diameter of a selection handle's dot, in px.
 *
 * The CSS draws the ring with `box-shadow` rather than `border` on purpose:
 * a border adds to the box, so the painted circle would stop being
 * `AFFORDANCE_DOT` across while this constant still claimed it was — and the
 * placement maths below measures clearance in exactly these units.
 */
export const AFFORDANCE_DOT = 14

/** Gap between the action lozenge and the selection it belongs to, in px. */
export const LOZENGE_GAP = 8

/**
 * Where the condensed action lozenge goes, in doc coordinates.
 *
 * **It is centred on the PAGE, not on the selection**, and that is what retired
 * `menuAffordanceX`. That function existed to keep a selection-centred menu off
 * the start handle, because the two shared a row and a selection narrower than
 * one handle put them on top of each other (reported from an iPhone, 0.6.0).
 * Centre on the page instead and the overlap cannot arise — so the rule goes,
 * rather than being carried with a condition nobody can explain later.
 *
 * Vertically it is ABOVE the selection when there is room and BELOW otherwise,
 * never over it. `bounds` is the VISIBLE band of the document in the same
 * coordinates, so a lozenge is only ever placed somewhere a finger can reach.
 *
 * The one case with no good answer is a selection with room for the lozenge on
 * neither side — it is taller than the viewport, so its first and last lines
 * are off screen anyway. That takes the side with more room and clamps, which
 * is the only choice left; `side` is returned so the caller can style what
 * actually happened rather than what it asked for.
 */
export function lozengePlacement(
  selection: { top: number; bottom: number },
  size: { width: number; height: number },
  bounds: { left: number; top: number; right: number; bottom: number },
  gap: number = LOZENGE_GAP
): { x: number; y: number; side: 'above' | 'below' } {
  const centred = (bounds.left + bounds.right - size.width) / 2
  // Clamped into the visible band, and `max` LAST so a lozenge wider than the
  // document sits at its left edge rather than off it.
  const x = Math.max(bounds.left, Math.min(centred, bounds.right - size.width))

  const roomAbove = selection.top - gap - bounds.top
  const roomBelow = bounds.bottom - (selection.bottom + gap)
  const side: 'above' | 'below' =
    roomAbove >= size.height
      ? 'above'
      : roomBelow >= size.height
      ? 'below'
      : roomAbove >= roomBelow
      ? 'above'
      : 'below'

  const wanted =
    side === 'above'
      ? selection.top - gap - size.height
      : selection.bottom + gap
  const y = Math.max(bounds.top, Math.min(wanted, bounds.bottom - size.height))
  return { x, y, side }
}

export class TosijsStyledEditor extends WebComponent<EditableParts> {
  static formAssociated = true

  static preferredTagName = 'tosijs-styled-editor'

  static initAttributes = {
    widgets: 'none' as 'none' | 'minimal' | 'default',
    localized: false,
    name: '',
    required: false,
  }

  static shadowStyleSpec: TosiStyleSheet = {
    ':host': {
      display: 'flex',
      flexDirection: 'column',
      position: 'relative',
      // Pen-ink blue. Everything else is mixed from it, so a consumer can
      // re-theme the whole chrome by setting this one property.
      '--editor-ink': '#27488c',
      '--editor-surface': 'Canvas',
      // Paired with the surface. A consumer that themes one MUST theme both:
      // mapping only the surface to a dark page left black text on near-black.
      '--editor-text': 'CanvasText',
      // Two chrome tints so the menubar, the toolbar and the page read as
      // three distinct surfaces rather than one slab.
      '--editor-menubar-bg':
        'color-mix(in oklab, var(--editor-ink) 14%, var(--editor-surface))',
      '--editor-toolbar-bg':
        'color-mix(in oklab, var(--editor-ink) 6%, var(--editor-surface))',
      '--editor-edge':
        'color-mix(in oklab, var(--editor-ink) 25%, transparent)',
      '--editor-chrome-text':
        'color-mix(in oklab, var(--editor-ink) 30%, var(--editor-text))',
      background: 'var(--editor-surface)',
      color: 'var(--editor-text)',
      // So Canvas/CanvasText track the system scheme when nobody themes us
      colorScheme: 'light dark',
    },
    ':host ::slotted(*)': {
      flex: '0 0 auto',
    },
    ':host [part="menubar"]': {
      flexShrink: '0',
      padding: '0 2px',
      display: 'flex',
      gap: '0',
      flex: '0 0 auto',
      flexWrap: 'wrap',
      alignItems: 'center',
      background: 'var(--editor-menubar-bg)',
      borderBottom: '1px solid var(--editor-edge)',
    },
    ':host(:not([has-menubar])) [part="menubar"]': {
      display: 'none',
    },
    ':host [part="toolbar"]': {
      flexShrink: '0',
      padding: '1px 3px',
      display: 'flex',
      gap: '1px',
      flex: '0 0 auto',
      flexWrap: 'wrap',
      alignItems: 'center',
      background: 'var(--editor-toolbar-bg)',
      borderBottom: '1px solid var(--editor-edge)',
    },
    ':host(:not([has-toolbar])) [part="toolbar"]': {
      display: 'none',
    },
    ':host [part="doc"]': {
      flex: '1 1 auto',
      // A flex child defaults to min-height:auto, which refuses to shrink below
      // its content — so in a constrained host the document pushed the menubar
      // and toolbar out of view instead of scrolling. min-height:0 lets it
      // shrink, and overflow-y below then does the scrolling.
      minHeight: '0',
      background: 'var(--editor-surface)',
      padding: '8px',
      cursor: 'text',
      overflowY: 'auto',
      position: 'relative',
      // DOUBLE-TAP SELECTS A WORD here, but to a touch browser a double tap is
      // zoom — so the gesture that selects also zoomed the page. `manipulation`
      // turns off double-tap zoom (and its 300ms click delay) while KEEPING
      // panning and pinch-zoom, so scrolling the document and zooming
      // deliberately both still work. `none` would break both.
      touchAction: 'manipulation',
      transition: 'padding-top 0.15s ease-out, padding-bottom 0.15s ease-out',
    },
    // Blocks inside doc
    ':host [part="doc"] > *': {
      position: 'relative',
      padding: '4px 8px',
      margin: '0',
    },
    ':host [part="doc"] > blockquote': {
      padding: '4px 40px',
    },
    // Images are leaf nodes, so selection and deletion already treat one as a
    // single thing; it just must not blow out of the column.
    ':host [part="doc"] img': {
      maxWidth: '100%',
      height: 'auto',
      verticalAlign: 'bottom',
    },
    ':host [part="doc"] a': {
      color: 'color-mix(in oklab, var(--editor-ink) 65%, var(--editor-text))',
      textDecoration: 'underline',
    },
    ':host [part="doc"] .footnote-ref': {
      fontSize: '0.75em',
      lineHeight: '0',
      verticalAlign: 'super',
    },
    ':host [part="doc"] .footnote-ref a': {
      textDecoration: 'none',
      padding: '0 1px',
    },
    ':host [part="doc"] ol.footnotes': {
      marginTop: '16px',
      paddingTop: '8px',
      borderTop: '1px solid var(--editor-edge)',
      fontSize: '0.85em',
    },
    // An LTR run inside an RTL paragraph inherits the paragraph's base
    // direction, so leading/trailing neutrals — a URL's slashes, a trailing
    // period, a leading bracket — resolve to the WRONG side even though the
    // letters themselves render left-to-right. Code, keys and sample output are
    // left-to-right by nature, so give them their own isolate. `:not([dir])`
    // leaves an explicit direction on the element alone.
    ':host [part="doc"] code:not([dir]), :host [part="doc"] kbd:not([dir]), :host [part="doc"] samp:not([dir])':
      {
        direction: 'ltr',
        unicodeBidi: 'isolate',
      },
    // Markers in the text are INERT: no size, no paint, no replaced element.
    // A 2px <input> here is a replaced element and breaks the shaping run —
    // that is what split Arabic words around the caret in both engines.
    // NO BOX. These were `display: inline; font-size: 0`, but an empty inline
    // box still contributes a strut to its line: in WebKit that grew the
    // paragraph containing the selection by ~5px and shifted everything after
    // it, which is the "metric difference" between a selected paragraph and an
    // unselected one. `display: contents` generates no box at all, so the
    // markers cannot affect layout. Nothing measures them directly any more —
    // see markerRect().
    ':host .sel-start, :host .sel-end': {
      display: 'contents',
    },
    // …and the visible caret is painted over the document from their positions.
    ':host [part="caret"]': {
      position: 'absolute',
      display: 'none',
      width: '2px',
      padding: '0',
      margin: '0',
      border: '0',
      outline: 'none',
      // iOS Safari ZOOMS THE PAGE when focus lands on a form control whose
      // computed font-size is under 16px, and this input is the focus target
      // that raises the mobile keyboard — measured at 11px (the UA default for
      // form controls), so every touch selection zoomed the document. The fix
      // has to be the font size: suppressing it with user-scalable=no or
      // maximum-scale on the viewport would disable pinch-zoom for everyone,
      // which fails WCAG 1.4.4. Nothing here is visible — the text is
      // transparent and width/height are set explicitly — so the size is free.
      fontSize: '16px',
      lineHeight: '1',
      background: 'var(--editor-text)',
      color: 'transparent',
      caretColor: 'transparent',
      pointerEvents: 'none',
      zIndex: '3',
    },
    ':host [part="caret"].-collapsed': {
      animation: 'blink 1s steps(2, start) infinite',
    },
    ':host .selection-edge': {
      position: 'absolute',
      display: 'none',
      width: '2px',
      pointerEvents: 'none',
      zIndex: '3',
    },
    ':host .selection-edge.-start': {
      background: 'color-mix(in oklab, green 70%, var(--editor-text))',
    },
    ':host .selection-edge.-end': {
      background: 'color-mix(in oklab, red 70%, var(--editor-text))',
    },
    // The squiggle. skip-ink off, because a spelling underline that dodges
    // descenders reads as a rendering artefact rather than a mark.
    // Change marks are styled in CORE even though the behaviour is a plugin. A
    // `<tosi-del>` without its strikethrough renders deleted text as ordinary
    // prose — the opposite of what the document says — so this is correctness,
    // not decoration.
    ':host tosi-ins': {
      textDecoration: 'underline',
      textDecorationColor: 'color-mix(in oklab, green 60%, var(--editor-text))',
      background: 'color-mix(in oklab, green 12%, transparent)',
    },
    ':host tosi-del': {
      textDecoration: 'line-through',
      textDecorationColor: 'color-mix(in oklab, red 60%, var(--editor-text))',
      background: 'color-mix(in oklab, red 12%, transparent)',
      opacity: '0.75',
    },
    ':host tosi-misspelling': {
      textDecoration: 'underline wavy',
      textDecorationColor: 'color-mix(in oklab, red 70%, var(--editor-text))',
      textDecorationSkipInk: 'none',
      textUnderlineOffset: '2px',
    },
    ':host .selected': {
      background:
        'color-mix(in oklab, var(--editor-ink) 42%, color-mix(in oklab, white 38%, var(--editor-surface)))',
    },
    // Selected blocks
    ':host .selected-block': {
      background:
        'color-mix(in oklab, var(--editor-ink) 12%, color-mix(in oklab, white 21%, var(--editor-surface)))',
    },
    ':host .first-block': {
      position: 'relative',
    },
    ':host .last-block': {
      position: 'relative',
    },
    // Spanified characters in debug mode — inset box-shadow to visualize spans
    '.debug .spanified': {
      boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.15)',
    },
    // Word spans — inline to avoid disrupting line height
    ':host .spanified-word': {
      display: 'inline',
    },
    // Annotations
    ':host .annotation::after': {
      position: 'relative',
      top: '-4px',
      content: '"\\2020"',
    },
    ':host .annotation > span': {
      display: 'block',
      padding: '4px 8px',
      fontWeight: 'normal',
      fontStyle: 'normal',
      fontSize: '12px',
      background: '#ffc',
      position: 'absolute',
      right: '0',
      maxWidth: '200px',
    },
    // User-select disabled on doc
    ':host [part="doc"] *': {
      userSelect: 'none',
      webkitUserSelect: 'none',
    },
    // Lists
    ':host ul, :host ol': {
      paddingLeft: '30px',
    },
    // Debug mode — sel-start/end visible, selected blocks outlined
    '.debug .sel-start': {
      background: 'green',
      opacity: '0.5',
      width: '2px',
      minHeight: '1em',
      display: 'inline-block',
    },
    '.debug .sel-end': {
      background: 'red',
      opacity: '0.5',
      width: '2px',
      minHeight: '1em',
      display: 'inline-block',
    },
    '.debug .selected-block': {
      outline: '1px dashed blue',
    },
    // Grid-based tables
    ':host .editor-table': {
      display: 'grid',
      listStyle: 'none',
      padding: '0',
      margin: '8px 0',
      border: '1px solid #ccc',
      borderRadius: '2px',
    },
    ':host .editor-table > li': {
      padding: '4px 8px',
      borderRight: '1px solid #ddd',
      borderBottom: '1px solid #ddd',
      minHeight: '1.5em',
      outline: 'none',
    },
    ':host .editor-table > li.table-header': {
      fontWeight: 'bold',
      background: '#f0f0f0',
    },
    // Touch selection affordances
    ':host .touch-affordances': {
      display: 'none',
      position: 'absolute',
      pointerEvents: 'none',
      zIndex: '1000',
      top: '0',
      left: '0',
      width: '0',
      height: '0',
      transition: 'opacity 0.1s ease-out',
    },
    ':host .touch-affordance': {
      position: 'absolute',
      width: `${AFFORDANCE_HIT}px`,
      height: `${AFFORDANCE_HIT}px`,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      pointerEvents: 'auto',
      touchAction: 'none',
      background: 'transparent',
      transition: 'left 0.1s ease-out, top 0.1s ease-out',
    },
    ':host .touch-affordances.dragging .touch-affordance': {
      transition: 'none',
    },
    // The painted dot: centred in its hit box by the flex rules above, so the
    // placement maths positions the DOT and the box follows for free.
    //
    // The ring is a `box-shadow`, not a `border`: a border would add 3px to a
    // 14px circle and the geometry would be measuring something the CSS no
    // longer draws.
    ':host .touch-icon': {
      width: `${AFFORDANCE_DOT}px`,
      height: `${AFFORDANCE_DOT}px`,
      borderRadius: '50%',
      background: '#0078ff',
      boxShadow: '0 0 0 1.5px white, 0 1px 3px rgba(0,0,0,0.4)',
    },
    // The action lozenge. Condensed by default — the common actions inline,
    // behind a chevron that turns the same element into a vertical menu. One
    // element in two states rather than a button that spawns a menu, so there
    // is nothing to position twice and no second dismissal path.
    ':host .touch-lozenge': {
      position: 'absolute',
      // HIDDEN by default, like `.touch-affordances` above — one rule, and it
      // needs its copy here now. The lozenge used to be a CHILD of that
      // element and was hidden by it; moving it out to the shadow root (so its
      // seven labels stop joining the document's `textContent`) took the
      // hiding away with the parent, and every editor painted a Cut/Copy/Paste
      // bar over its own content until the first click or tap. Both the show
      // and hide paths in `updateTouchAffordances` set `display` inline, so
      // this value governs exactly one window: upgrade to first interaction.
      display: 'none',
      flexDirection: 'row',
      alignItems: 'stretch',
      background: 'rgba(30,30,30,0.72)',
      // Translucency only reads as glass over the text it covers, and without
      // the blur the text shows through as noise behind the labels.
      backdropFilter: 'blur(12px) saturate(140%)',
      WebkitBackdropFilter: 'blur(12px) saturate(140%)',
      borderRadius: `${AFFORDANCE_HIT / 2}px`,
      border: '0.5px solid rgba(255,255,255,0.18)',
      zIndex: '1001',
      boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
      pointerEvents: 'auto',
      touchAction: 'none',
      overflow: 'hidden',
      transition:
        'left 0.1s ease-out, top 0.1s ease-out, opacity 0.1s ease-out',
    },
    // Out of the way while a bound is being dragged: the finger is where the
    // lozenge would be, and the selection it describes is still moving. Its own
    // class, because it is no longer a descendant of `.touch-affordances`.
    ':host .touch-lozenge.-dragging': {
      opacity: '0',
      pointerEvents: 'none',
      transition: 'none',
    },
    ':host .touch-lozenge.-expanded': {
      flexDirection: 'column',
      borderRadius: '14px',
    },
    ':host .touch-lozenge-item': {
      background: 'transparent',
      color: 'white',
      border: 'none',
      borderRadius: '0',
      margin: '0',
      padding: '0 18px',
      minHeight: `${AFFORDANCE_HIT}px`,
      fontSize: '15px',
      whiteSpace: 'nowrap',
      textAlign: 'left',
    },
    // Hidden in the condensed state, revealed by the chevron. `display: none`
    // rather than a second element list, so the expanded menu cannot drift out
    // of step with the condensed one.
    ':host .touch-lozenge:not(.-expanded) .touch-lozenge-item.-extra': {
      display: 'none',
    },
    ':host .touch-lozenge-item:active': {
      background: 'rgba(255,255,255,0.22)',
    },
    ':host .touch-lozenge-chevron': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: `${AFFORDANCE_HIT}px`,
      minHeight: `${AFFORDANCE_HIT}px`,
      padding: '0',
      background: 'transparent',
      border: 'none',
      borderRadius: '0',
      margin: '0',
      color: 'white',
    },
    ':host .touch-lozenge-chevron svg': {
      width: '18px',
      height: '18px',
      stroke: 'white',
      fill: 'none',
      transition: 'transform 0.15s ease-out',
    },
    ':host .touch-lozenge.-expanded .touch-lozenge-chevron svg': {
      transform: 'rotate(90deg)',
    },
  }

  /**
   * Toolbar buttons and menus are LIGHT DOM (slotted), and `::slotted()` rules
   * lose the cascade to the host page's own `button` styles — which is how the
   * buttons ended up as white chips on the tinted bars. A light stylesheet is
   * scoped by tag name at document level, so it competes on equal terms.
   */
  static lightStyleSpec: TosiStyleSheet = {
    // Scoped to OUR popups via the marker in toolbar.ts — these are tosijs-ui's
    // global menu variables, and setting them at :root would recompact every
    // menu on the page, including the doc system's own.
    '.tosijs-styled-editor-menu': {
      // 48px is a phone touch target; these are dense text command lists
      '--menu-item-height': '30px',
      // …but the text wants real horizontal breathing room
      '--menu-item-padding': '0 16px',
      '--menu-separator-margin': '4px 0',
      '--menu-inset': '4px',
    },
    'tosijs-styled-editor button[slot="toolbar"]': {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '26px',
      height: '26px',
      padding: '0',
      border: '0',
      borderRadius: '4px',
      background: 'transparent',
      boxShadow: 'none',
      color: 'var(--editor-chrome-text) !important',
      cursor: 'pointer',
    },
    'tosijs-styled-editor button[slot="toolbar"]:hover:not([disabled])': {
      background: 'color-mix(in oklab, currentColor 16%, transparent)',
    },
    'tosijs-styled-editor button[slot="toolbar"]:active:not([disabled])': {
      background: 'color-mix(in oklab, currentColor 28%, transparent)',
    },
    'tosijs-styled-editor button[slot="toolbar"][disabled]': {
      opacity: '0.35',
      cursor: 'default',
      background: 'transparent',
    },
    'tosijs-styled-editor button[slot="toolbar"] svg': {
      width: '18px',
      height: '18px',
    },
    'tosijs-styled-editor [slot="menubar"] button': {
      background: 'transparent',
      border: '0',
      boxShadow: 'none',
      borderRadius: '4px',
      padding: '4px 10px',
      color: 'var(--editor-chrome-text) !important',
      cursor: 'pointer',
    },
    'tosijs-styled-editor [slot="menubar"] button:hover': {
      background: 'color-mix(in oklab, currentColor 16%, transparent)',
    },
    'tosijs-styled-editor [slot="menubar"] button svg': {
      width: '16px',
      height: '16px',
    },
  }

  selectable!: Selectable
  /** Set from `initAttributes` at runtime; `declare` so no field is emitted over it */
  declare widgets: 'none' | 'minimal' | 'default'
  /** Show a language picker — the built-in widgets are always translatable */
  declare localized: boolean
  active = true
  pastemode: 'merge' | 'remove' | 'preserve' | 'paragraphs' = 'merge'

  private undo: string[] = []
  private undoDepth = 0
  private reasonForLastUndo?: string
  private lastKey = 0
  private lastCursorX = 0
  private isInitialized = false

  // Touch affordance state
  private touchAffordances: HTMLElement | null = null
  private touchHandleStart: HTMLElement | null = null
  private touchHandleEnd: HTMLElement | null = null
  /**
   * The action lozenge. Built once alongside the handles rather than created on
   * demand: it is as much a part of a touch selection as the handles are, and
   * the old round button that spawned a separate menu meant two things to
   * place, two dismissal paths and two action lists.
   */
  private touchLozenge: HTMLElement | null = null
  private lozengeExpanded = false
  private isTouchInteraction = false
  // Per-pointer drag state for multitouch support
  private touchDrags = new Map<
    number,
    { target: 'start' | 'end'; offsetX: number; offsetY: number }
  >()

  // Column resize state
  private resizeTable: HTMLElement | null = null
  private resizeCol = -1
  private resizeStartX = 0
  private resizeStartWidths: number[] = []

  private _value = ''

  /** Get doc innerHTML excluding UI affordances */
  private get docHTML(): string {
    this.touchAffordances?.remove()
    // Spelling marks are VIEW state, not content. Leaving them in would put
    // `<tosi-misspelling>` into the form value, into every undo snapshot, and
    // into whatever the host persists — so a document would carry a record of
    // which words were once flagged, by a dictionary it no longer has.
    const restore = (
      Array.from(
        this.parts.doc.querySelectorAll(MISSPELLING_TAG)
      ) as HTMLElement[]
    ).map((el) => ({
      el,
      parent: el.parentNode!,
      next: el.nextSibling,
      children: Array.from(el.childNodes),
    }))
    for (const { el, parent } of restore) {
      while (el.firstChild) parent.insertBefore(el.firstChild, el)
      el.remove()
    }

    const html = this.parts.doc.innerHTML

    // Put them back exactly where they were, so reading `value` never changes
    // what the user is looking at.
    //
    // REVERSE ORDER IS LOAD-BEARING. A mark's saved anchor is very often the
    // NEXT mark: marks become adjacent siblings as soon as anything calls
    // normalize(), which collapses the empty text nodes `Range.insertNode`
    // leaves between them — and `Selectable.normalize()` runs on nearly every
    // edit path. Restoring forwards reaches an anchor that is still detached,
    // `insertBefore` throws NotFoundError mid-loop, and every remaining mark
    // stays unwrapped permanently. Since `updateUndo()` reads this getter
    // first thing on keypress, that one throw also skips the undo snapshot and
    // `setFormValue`, and the listener swallows it. Going last-to-first, every
    // anchor is back in the tree before anything points at it.
    for (const { el, parent, next, children } of restore.reverse()) {
      // Belt and braces: never throw out of a getter for VIEW state. If an
      // anchor somehow did not come back, put the mark at the end rather than
      // losing every later one.
      parent.insertBefore(el, next && next.parentNode === parent ? next : null)
      for (const child of children) el.appendChild(child)
    }
    if (this.touchAffordances) {
      this.parts.doc.appendChild(this.touchAffordances)
    }
    return html
  }

  /** Set doc innerHTML and re-attach UI affordances */
  private set docHTML(html: string) {
    this.touchAffordances?.remove()
    this.parts.doc.innerHTML = html
    if (this.touchAffordances) {
      this.parts.doc.appendChild(this.touchAffordances)
    }
    // Replacing the document wipes every spelling mark, so a customError set
    // by an earlier check now names a word that is not there and points at a
    // detached node — and the field stays invalid with no way for the user to
    // see why. This setter is the single choke point for undo, redo,
    // `value =` and form reset, so re-deriving here covers all four.
    this.syncSpellingValidity()
  }

  get value(): string {
    return this.isInitialized ? this.docHTML : this._value
  }

  set value(html: string) {
    const oldValue = this._value
    this._value = html
    if (this.isInitialized && this.docHTML !== html) {
      this.docHTML = html
    }
    if (oldValue !== html && this.internals) {
      this.internals.setFormValue(html)
    }
  }

  /** The editable commands — extend this object to add custom commands */
  commands: Record<string, Command> = { ...commands }

  /**
   * Who authored edits produced by `reviseWith` — a person, or a model.
   */
  changeAuthor: ChangeAuthor = { id: 'user', name: 'You' }

  /**
   * Send prose out for revision and bring the result back as tracked changes.
   *
   * This is the LLM-proofreader path, and it is deliberately the SIMPLE half of
   * change tracking: we have the before text and the after text, so a word-level
   * diff produces the marks in one pass. Recording live keystrokes as changes is
   * the expensive half and is not this.
   *
   * ```js
   * await editor.reviseWith(async (text) => {
   *   const res = await fetch('/api/proofread', { method: 'POST', body: text })
   *   return (await res.json()).text
   * }, { id: 'gpt', name: 'Proofreader' })
   * ```
   *
   * WHAT GOES OUT is plain text, one block at a time. Formatting is deliberately
   * not sent: a model asked to preserve markup will sometimes not, and a
   * reviewer should be reviewing prose rather than diffing HTML. Marks inside a
   * block (a link, a bold run) are preserved because each text node is revised
   * in place — what the model never sees, it cannot damage.
   *
   * WHAT COMES BACK is untrusted. Only its TEXT is used — it is inserted as text
   * nodes inside change marks, never parsed as HTML — so a model that returns
   * `<script>` produces the literal characters, not an element. That is a
   * stronger guarantee than sanitizing would be, and it is why this does not go
   * through `sanitize`.
   *
   * Returns the number of changes introduced.
   */
  async reviseWith(
    revise: (text: string) => string | Promise<string>,
    author: ChangeAuthor = this.changeAuthor
  ): Promise<number> {
    defineChanges()
    // Take the selection markers OUT and leave them out. They split the text
    // nodes they sit in, so a caret inside a word would send the proofreader
    // two fragments — `The quick br` and `own fox jumps.` — to be rewritten
    // independently. Unlike spell checking we do not put them back: this
    // rewrites the prose the caret was pointing into, so there is no honest
    // position to restore it to. The host can re-place the caret afterwards.
    this.selectable.removeBounds()
    this.normalize()

    // Snapshot the nodes first: revising replaces them, which would invalidate
    // a live walk halfway through.
    const nodes: Text[] = []
    const walker = document.createTreeWalker(
      this.parts.doc,
      NodeFilter.SHOW_TEXT
    )
    let node: Node | null
    while ((node = walker.nextNode())) {
      const text = node as Text
      if (!text.data.trim()) continue
      // Never revise our own chrome or code, anything the author opted out
      // of, or text already under review. The base exclusions are shared with
      // spell checking rather than restated — the two copies had already
      // drifted in opposite directions, so a subtree marked
      // `spellcheck="false"` was still being shipped to the LLM.
      if (!isProseText(text, `${INS_TAG}, ${DEL_TAG}`)) continue
      nodes.push(text)
    }

    let total = 0
    try {
      for (const text of nodes) {
        if (!text.isConnected) continue
        const revised = await revise(text.data)
        if (typeof revised !== 'string') continue
        total += applyRevision(text, revised, author, this.sessionId)
      }
    } finally {
      // A callback that throws or rejects half way used to escape past this,
      // leaving the document PARTLY revised, outside the undo stack, with
      // setFormValue still holding the pre-revise HTML. Whatever was applied
      // before the failure is real and has to be recorded.
      if (total > 0) {
        this.normalize()
        this.updateUndo('new', 'revise')
      }
    }
    return total
  }

  /**
   * Record live edits as tracked changes.
   *
   * The whole mechanism is one predicate, re-evaluated only when the insertion
   * point might have moved: **is the caret already inside an insertion that is
   * mine, from this session?** If yes, typing just appends to it. If no, a new
   * one is opened. Deleting wraps rather than removes.
   *
   * That is why this is far cheaper than it looks. There is no per-operation
   * bookkeeping and no boundary cases to enumerate — a continuous run of typing
   * stays in one `<tosi-ins>` because the predicate keeps being true, and it
   * stops being true exactly when it should: a click elsewhere, an arrow key, a
   * new line, a new session.
   */
  trackChanges = false

  /**
   * Record a cross-block merge as *blocks out, blocks in* instead of refusing
   * it. **Still OFF, and the reason has CHANGED — see below before flipping it.**
   *
   * ## Fixed (board #3107)
   *
   * The resolution defect this flag was created for is gone. `trackDeletion`
   * used to decline any block with nothing to mark — empty, inline-wrapper-only
   * or already fully struck — so accepting such a merge left the block standing:
   *
   *     <p>First</p><p></p><p>Third</p>  + Delete in the empty block
   *       tracking off          → <p>First|</p><p>Third</p>
   *       tracking on, accepted → <p></p><p>First|</p><p>Third</p>   WAS
   *       tracking on, accepted → <p>First|</p><p>Third</p>          NOW
   *
   * "Nothing to strike" is not "nothing to record": a block-level strike always
   * writes its mark, because `BLOCK_DELETE_ATTR` is the only record that the
   * BLOCK — not merely its contents — is proposed for removal. The proposal is
   * also anchored at `blocksOut[0]` now, so it cannot end up downstream of the
   * blocks it supersedes. Guarded by `accepting a tracked merge matches the
   * untracked result`, which states the contract as a property rather than as a
   * list of shapes, and by two `falsify` entries.
   *
   * ## What still gates it: #3090, identity ownership
   *
   * A block-scoped proposal is a COPY that coexists with the originals it
   * supersedes, and `id` cannot be in two places at once. While a merge is
   * pending every `id` in the merged block answers twice, so `getElementById`
   * picks by document order and `querySelectorAll('#x')` returns two. Known and
   * bounded — resolution clears it — but nobody has DECIDED who owns identity
   * while pending or who inherits it on resolution.
   *
   * That is not a patch. The one attempt (stripping `id` from the clone, 0.6.0
   * B-1 remediation) implemented neither model and permanently destroyed every
   * descendant id on accept; it is reverted, and `resolvedClone` carries the
   * reasoning so the shortcut is not retried. Either coherent model changes
   * RESOLUTION, which is the code that produced blockers in three consecutive
   * review rounds, and has to hold for accept-all, reject-all, per-id in both
   * orders, a chain with a struck intermediate proposal, and undo across any of
   * those. The board says it wants its own cycle with tests written first.
   *
   * So the flag stays, with a narrower reason: the feature is correct about
   * STRUCTURE and undecided about IDENTITY.
   *
   * With it off, a cross-block merge is REFUSED while tracking — `0.5.x`'s
   * behaviour — through `merge-blocks-backward`, `merge-blocks-forward` and
   * `merge-blocks-selection`. Unlike 0.5.x those refusals are not overridable,
   * for the same reason `merge-blocks-not-mergeable` is not: an override that
   * half-applies a gesture is what three earlier rounds kept producing.
   *
   * Turning it on is supported for working ON the feature, and for a document
   * with no `id` attributes it is now believed sound. It is not a supported
   * configuration for a document you care about.
   */
  trackStructuralEdits = false

  /**
   * When a drag selection snaps to word boundaries: `'touch'` (the default),
   * `'always'` or `'never'`.
   *
   * The default is per-pointer on purpose. A mouse user gets the platform's own
   * behaviour — character precision, double-click for a word — because rounding
   * a drag they aimed out to the nearest words is the editor overriding them. A
   * fingertip has no precision to override, so snapping is what makes a drag
   * across a word select that word. One editor answers differently for the two,
   * which is what a hybrid laptop needs.
   *
   * A getter/setter over the `Selectable`'s own field, so it can be changed at
   * any time and takes effect on the next drag — including before connection,
   * which the creator form (`tosijsStyledEditor({ stickySelection: 'never' })`)
   * relies on.
   *
   * It was a plain field assigned once in `connectedCallback`, which made every
   * post-connection write silently inert while this comment promised otherwise
   * — a host's "snap to words" preference toggle would have been a dead
   * control. Nothing caught it because every test set
   * `Selectable.stickySelection` directly, so deleting the one forwarding line
   * left the suite green (`reviews/0.6.0-pre-release.md`, M-2).
   */
  get stickySelection(): 'touch' | 'always' | 'never' {
    // The Selectable is the single source once it exists; the pending value
    // only covers the window before `connectedCallback` builds it.
    return this.selectable?.stickySelection ?? this.pendingStickySelection
  }

  set stickySelection(mode: 'touch' | 'always' | 'never') {
    this.pendingStickySelection = mode
    if (this.selectable) this.selectable.stickySelection = mode
  }

  /**
   * Holds `stickySelection` until there is a `Selectable` to hold it.
   *
   * No default of its own: `Selectable` declares it, and two copies of one
   * default is how they drift. Before connection the getter reads this, which
   * starts as the same literal only because it is assigned from nowhere else.
   */
  private pendingStickySelection: 'touch' | 'always' | 'never' = 'touch'

  /**
   * Identifies this editing session.
   *
   * Session, not just author, because reopening a document and typing at the
   * edge of your own earlier tracked insertion should open a NEW change — that
   * edit happened at a different time and a reviewer may want to treat it
   * separately. Without this, the two would silently merge into one change
   * bearing the older timestamp.
   */
  readonly sessionId = `s-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`

  /** The insertion the caret is in, if it is mine and from this session. */
  private currentInsertion(): HTMLElement | null {
    const ip = this.insertionPoint()
    const ins = ip?.closest(INS_TAG) as HTMLElement | null
    if (!ins) return null
    if (ins.getAttribute('data-author') !== this.changeAuthor.id) return null
    if (ins.getAttribute('data-session') !== this.sessionId) return null
    return ins
  }

  /**
   * Put the caret inside a current insertion, opening one if needed.
   *
   * Called before every typed character. When the predicate already holds this
   * is a no-op, which is the common case and why typing stays cheap.
   */
  private enterInsertion(): void {
    if (!this.trackChanges) return
    if (this.currentInsertion()) return
    const ip = this.insertionPoint()
    if (!ip || ip.closest(DEL_TAG)) return
    const ins = this.openInsertion()
    // Move the caret INTO the insertion, so the next character lands inside it.
    if (ins) ins.appendChild(ip)
  }

  /**
   * Create an empty insertion mark at the caret and return it.
   *
   * Shared by typing and by paste/drop, which differ only in what goes inside
   * and whether the caret follows.
   */
  private openInsertion(): HTMLElement | null {
    const ip = this.insertionPoint()
    if (!ip || ip.closest(DEL_TAG)) return null
    defineChanges()
    const ins = document.createElement(INS_TAG)
    this.stamp(ins)

    // NEVER nest one insertion inside another: `changes` would report two
    // overlapping ids and rejecting the outer would silently discard the
    // inner — and the bad case is typing or pasting inside SOMEONE ELSE'S
    // insertion, where rejecting their change throws away your text.
    //
    // But escaping to `enclosing.after(ins)` is not the answer either: it puts
    // the new mark after the WHOLE enclosing insertion, and `enterInsertion`
    // then drags the caret out of the word with it. Typing an X between QUICK
    // and BROWN inside another author's mark produced `QUICKBROWNX`.
    //
    // So SPLIT the enclosing insertion at the caret. The tail keeps the
    // original's attributes — it is the same change, still one id, still the
    // same author and session — and the new mark goes between the halves,
    // which is both non-nested and positionally honest. This is the gesture
    // `changes.ts` exists to support: a reviewer putting the caret inside a
    // proposed sentence and adjusting it.
    const enclosing = ip.closest(INS_TAG) as HTMLElement | null
    if (!enclosing?.parentNode) {
      ip.before(ins)
      return ins
    }

    const tail = document.createElement(INS_TAG)
    for (const attr of Array.from(enclosing.attributes)) {
      tail.setAttribute(attr.name, attr.value)
    }
    const after = document.createRange()
    after.setStartAfter(ip)
    after.setEnd(enclosing, enclosing.childNodes.length)
    tail.appendChild(after.extractContents())

    enclosing.after(ins)
    // NODE presence, not TEXT presence. `extractContents()` has already MOVED
    // everything after the caret into the tail, so gating on `textContent`
    // dropped a tail holding only an <img>, <br> or <hr> on the floor — no
    // mark, no entry in `changes`, no error. Reachable in one session: type,
    // insertImage, ArrowLeft, paste, and the image is gone.
    //
    // This is exactly the mistake `blockIsEmpty()` was extracted to prevent,
    // made in the same commit that extracted it. "Has no text" and "is empty"
    // are different questions and the difference is always content.
    // Node presence is necessary but NOT sufficient. Per the DOM extract
    // algorithm a Range whose start sits inside a partially-contained child
    // clones that child into the fragment even when the extracted subrange is
    // EMPTY — so a caret at the end of `<b>quick</b>` yields a tail of
    // `<tosi-ins data-change="c1"><b></b></tosi-ins>`. Re-attaching that mints
    // a phantom change sharing a live id, which `normalize()` does not
    // collapse: `changes` grows a ghost row with a duplicate key, it
    // accumulates with every edit, and it survives `acceptChanges()` as an
    // empty `<b>` nobody authored.
    //
    // `blockIsEmpty` is the shared predicate, and it had to be corrected to an
    // allowlist FIRST: as a denylist of replaced elements it answered "empty"
    // for an <svg>/<video>/<canvas> tail, so gating on it would have
    // re-introduced the very content loss this line was changed to fix, one
    // media kind over.
    if (tail.firstChild && !blockIsEmpty(tail)) ins.after(tail)
    return ins
  }

  /**
   * Mark nodes deleted instead of removing them.
   *
   * Two exceptions make this feel right rather than pedantic:
   *  - text inside MY current insertion is really removed. You are un-typing
   *    something you just typed; proposing a deletion of your own uncommitted
   *    proposal would be noise.
   *  - text already inside a `<tosi-del>` is left alone. It is deleted already.
   *
   * Returns true when it handled the nodes, so the caller skips its own removal.
   */
  private trackDeletion(nodes: Node[], gestureId?: string): boolean {
    if (!this.trackChanges) return false
    defineChanges()
    // One GESTURE is one change. `trackDeletion` hoists this above its loop
    // for exactly that reason — but routing every path through a per-node
    // `removeNode` lost the batch, so deleting one `<p>the <b>quick</b>
    // brown</p>` minted three ids and `acceptChanges(middleId)` left
    // `"the  brown"`, a document neither party proposed. Callers that are one
    // gesture pass their own id down.
    const id = gestureId ?? changeId()
    for (const node of nodes) {
      const el =
        node.nodeType === 3 ? (node as Text).parentElement : (node as Element)
      if (el?.closest(DEL_TAG)) continue
      const mine = el?.closest(INS_TAG) as HTMLElement | null
      if (
        mine &&
        mine.getAttribute('data-author') === this.changeAuthor.id &&
        mine.getAttribute('data-session') === this.sessionId
      ) {
        // un-typing my own uncommitted text
        node.parentNode?.removeChild(node)
        continue
      }

      // A whole BLOCK is marked by wrapping its CONTENTS, never the block.
      // `<tosi-del><p>…</p></tosi-del>` lands at document top level, and then
      // `block()` answers `tosi-del` for everything inside it — mis-targeting
      // setBlockType, selectedBlocks and Enter handling, and nesting on a
      // multi-block delete. Struck-through contents inside the original <p> is
      // also what a reviewer should see: the paragraph is still there, proposed
      // for removal.
      const asBlock =
        node.nodeType === 1 && node.parentNode === this.parts.doc
          ? (node as Element)
          : null

      // "NOTHING TO STRIKE" IS NOT "NOTHING TO RECORD" — and conflating the two
      // is why `trackStructuralEdits` shipped off in 0.6.0 (board #3107).
      //
      // These two skips used to apply to blocks as well, and for an INLINE
      // deletion they are right: there is no content to mark, or it is already
      // marked, so re-marking is noise. For a BLOCK-level strike they are
      // wrong, because the thing being proposed for removal is the BLOCK, and
      // `BLOCK_DELETE_ATTR` on the mark is the only record of that — it is what
      // `acceptChanges`' sweep reads to decide the block leaves. No mark, no
      // attribute, no removal: the block survived the accept.
      //
      // Concretely: `trackStructuralEdit` calls `removeBounds()` before asking
      // for the strike, so a block that `blockIsEmpty()` admitted — it skips
      // the bounds markers deliberately — has NO children by the time this
      // runs. `<p>First</p><p></p><p>Third</p>` + Delete accepted to
      // `<p></p><p>First</p><p>Third</p>`: the empty block outlived the
      // gesture whose whole effect was that it stop existing.
      //
      // So an empty `<tosi-del data-block-delete>` is the correct mark, not a
      // degenerate one. It says "this block, which happens to hold nothing, is
      // proposed for removal", accept removes the block, and reject unwraps the
      // mark and leaves the empty block exactly as it was.
      //
      // The already-struck skip went the same way, and the predicate behind it
      // is its own argument: `isFullyStruck` had to be CORRECTED once already,
      // because `<p>keep <tosi-del>cut</tosi-del></p>` answered "already
      // deleted" — the surviving text is a text node, not an element child —
      // the block was skipped, and accepting the merge left that text in the
      // document TWICE. Skipping a block was never right; the predicate was
      // only wrong in a way that made the symptom smaller. It is deleted with
      // the skip.
      //
      // Nesting a mark inside a mark, which the skip existed to avoid, is fine
      // and honest: `acceptChange` removes a `<tosi-del>` whole, so accepting
      // "remove this block" takes another author's pending deletion of its
      // contents with it — the only thing it could mean — and rejecting unwraps
      // ours and hands theirs back.
      const del = document.createElement(DEL_TAG)
      this.stamp(del, id)

      if (asBlock) {
        // Record that this mark stands for the WHOLE BLOCK, not just the text
        // it happens to contain. Accepting it should take the block with it —
        // and that cannot be INFERRED later from "the block is now empty",
        // because an ordinary inline deletion of all a block's text looks
        // identical and must leave the empty block (and its caret) standing.
        del.setAttribute(BLOCK_DELETE_ATTR, '')
        while (asBlock.firstChild) del.appendChild(asBlock.firstChild)
        asBlock.appendChild(del)
      } else {
        node.parentNode?.insertBefore(del, node)
        del.appendChild(node)
      }
    }
    return true
  }

  /**
   * The next thing a deletion gesture should actually consume.
   *
   * Text already inside a `<tosi-del>` is left alone — that is the documented
   * policy and it is right. What was missing is that nothing WALKED PAST such
   * a mark: `previousLeafNode` kept handing back the character inside the mark
   * the previous keystroke had just created, `trackDeletion` correctly refused
   * it, and returned true anyway — so the caller skipped its own removal too
   * and the key did nothing. Backspace worked exactly once and was then dead
   * forever, and a document opened with someone else's `<tosi-del>` in it was
   * dead at that mark from the first press.
   *
   * Only while tracking. With tracking off there are no marks to skip.
   */
  private deletionTarget(
    from: Node,
    scope: Node,
    direction: 'back' | 'forward'
  ): Node | null {
    const step = direction === 'back' ? previousLeafNode : nextLeafNode
    let node = step(from, scope, deletableFilter)
    if (!this.trackChanges) return node
    const deleted = (n: Node): boolean => {
      const el = n.nodeType === 3 ? (n as Text).parentElement : (n as Element)
      return !!el?.closest(DEL_TAG)
    }
    // Bounded by the walk itself: each step strictly advances toward the end
    // of `scope`, so this terminates when the scope is exhausted.
    while (node && deleted(node)) {
      node = step(node, scope, deletableFilter)
    }
    return node
  }

  /**
   * Remove a node — or, under change tracking, mark it deleted in place.
   *
   * EVERY destructive path goes through this. It used to be that only the
   * selection-delete loop consulted `trackDeletion`, so the six other paths
   * (caret Backspace and Delete, fully-selected interior blocks, both list
   * paths, the empty-block sweep) deleted raw: the content left the document
   * with no `<tosi-del>`, no entry in `changes`, and no way for
   * `rejectChanges()` to bring it back. A tracking gate that fails OPEN on the
   * commonest gesture in the editor is worse than no gate.
   */
  private removeNode(node: Node, gestureId?: string): void {
    if (!this.trackDeletion([node], gestureId))
      node.parentNode?.removeChild(node)
  }

  /**
   * Delete one character from an end of a text node, honouring tracking.
   *
   * Under tracking the character has to be WRAPPED, and a `<tosi-del>` needs a
   * node to wrap — so split it out of the run first. `splitText` is exact
   * here; the caller has already established there is more than one character.
   */
  private deleteEdgeCharacter(text: Text, end: 'start' | 'end'): void {
    if (!this.trackChanges) {
      text.data = end === 'end' ? text.data.slice(0, -1) : text.data.slice(1)
      return
    }
    // Check BEFORE splitting. `trackDeletion` refuses text already inside a
    // <tosi-del>, so splitting first would carve the run in half for a
    // deletion that is then declined — leaving the document restructured for
    // no reason. Callers navigate with `deletionTarget`, so this should not
    // be reachable; a split that cannot be undone is worth the second guard.
    if (text.parentElement?.closest(DEL_TAG)) return
    const char = end === 'end' ? text.splitText(text.data.length - 1) : text
    if (end === 'start') char.splitText(1)
    // No gesture id: every call here is a single keystroke deleting a single
    // character, and each is its own change. (Coalescing a RUN of backspaces
    // into one change, the way a run of typing coalesces into one insertion,
    // is a separate job — TODO.md.)
    this.trackDeletion([char])
  }

  /**
   * Whether a deletion that would RESTRUCTURE blocks should be refused.
   *
   * Merging two paragraphs, or pulling a list item out of its list, deletes a
   * paragraph break — and change tracking has no representation for one yet.
   * Doing it anyway would silently rewrite the document's structure with no
   * record, which is the failure this whole pass is about. Refusing is the
   * honest answer until line-break tracking exists (TODO.md).
   */
  private get refusesStructuralDelete(): boolean {
    return this.trackChanges
  }

  /**
   * Decline a structural edit, and SAY SO.
   *
   * The refusal is right, but it was the only refusal in this codebase that
   * made no sound — `commands.ts` complains when it declines, and this did
   * not. `preventDefault()` has already run by the time we get here, so from
   * the user's side the key is simply dead, with no signal at any layer for a
   * host to explain it. Cancelable so a host can decide to allow it, and
   * `detail.reason` names which edit was refused.
   */
  /**
   * Move the bounds markers out of a block that is about to be removed.
   *
   * A block proposed by a structural edit is pure proposal, so rejecting it
   * MUST take the block — but the caret is sitting in it, and an editor with no
   * insertion point silently swallows everything typed into it. So the caret
   * moves to the end of the preceding block, which for a rejected merge is
   * where the restored text now ends.
   */
  private rescueCaretFrom(block: Element): void {
    const markers = Array.from(
      block.querySelectorAll('.sel-start, .sel-end, .caret')
    )
    if (!markers.length) return

    // Walk OUT to the top-level block, however deep the doomed node sits. The
    // first version tested exactly ONE level, so a mark nested inside another
    // left `from` pointing at a node whose siblings were both null — and the
    // fallback branch DELETED the caret, leaving an editor that silently
    // swallowed every keystroke.
    let top: Element = block
    while (top.parentElement && top.parentElement !== this.parts.doc) {
      top = top.parentElement
    }

    // The containment guards the local version of this also applied are
    // redundant for a SIBLING of `top`: `block` is inside `top`, so no sibling
    // of `top` can contain it or be contained by it.
    const host =
      this.siblingBlock(top, 'back') ?? this.siblingBlock(top, 'forward')

    for (const marker of markers) {
      // NEVER drop it. An editor with no insertion point accepts no input, and
      // there is no blur handler to re-seed one.
      if (host) host.appendChild(marker)
      else this.parts.doc.appendChild(marker)
    }
  }

  /**
   * A block's content as it would read if MY pending changes were accepted.
   *
   * Cloned, so the original is untouched. Insertions become plain text and
   * deletions really go, so the proposal reads as the document reads NOW —
   * which is what a reviewer is being asked to compare against. Marks are not
   * copied: a copy cannot carry a mark's identity, and the originals keep
   * theirs and stay independently resolvable. Selection chrome is dropped: the
   * caret is placed deliberately at the join afterwards, and a cloned marker
   * would be a second caret.
   */
  private resolvedClone(block: Element): DocumentFragment {
    const frag = document.createDocumentFragment()
    for (const child of Array.from(block.childNodes)) {
      frag.appendChild(child.cloneNode(true))
    }
    for (const el of Array.from(
      frag.querySelectorAll('.sel-start, .sel-end, .caret')
    )) {
      el.remove()
    }
    for (const del of Array.from(frag.querySelectorAll(DEL_TAG))) del.remove()
    for (const ins of Array.from(frag.querySelectorAll(INS_TAG))) unwrap(ins)

    // IDENTITY IS DELIBERATELY LEFT ALONE HERE, and that is not an oversight.
    //
    // A proposal is a COPY that coexists with the originals it supersedes, and
    // `id` cannot be in two places at once. There are exactly two coherent
    // models: the original owns identity while pending and the proposal
    // inherits it on ACCEPT, or the proposal owns it and the original is
    // restored on REJECT. Either needs resolution to transfer it.
    //
    // Stripping it here implemented neither. It removed identity from the
    // proposal and left the originals to be removed by `acceptChanges`, so
    // accepting a merge permanently destroyed every descendant `id` — silently,
    // reaching `value` and `setFormValue`, leaving in-document `href="#x"`,
    // `aria-labelledby` and `label[for]` pointing at nothing, with no DOM or
    // a11y error anywhere. Turning tracking ON destroyed identity that tracking
    // off preserves (`reviews/0.6.0-remediation-rereview.md`, B-2).
    //
    // So this is back to duplicate ids WHILE A MERGE IS PENDING, which is a
    // known tracked defect (`0.6.0-structural-tracking-r2.md` M-2, board #3090)
    // and strictly better than permanent loss. Choosing between the two models
    // is a change to resolution, and resolution is the code that has produced
    // blockers in three consecutive rounds — so it is a planned task, not a
    // patch inside a remediation.
    return frag
  }

  /**
   * A block like `model`, without the selection state stuck to it.
   *
   * `.selected-block` / `.first-block` / `.last-block` describe a selection in
   * flight, not the document, and copying them onto a newly proposed block
   * makes it look selected to every subsequent query.
   */
  private blockLike(model: Element): Element {
    // cloneNode, NOT createElement. The spec's cloning steps carry a script's
    // "already started" flag; `createElement` starts a fresh element with the
    // flag clear. A `<script src>` parsed by the fragment parser is inert, and
    // that inertness is what makes a stored payload of that shape survivable —
    // it is what SECURITY.md leans on when it tells hosts to sanitize their
    // corpus while upgrading. Copying its attributes onto a fresh element
    // resurrected it: verified in a live Chrome tab, the parsed script never
    // fetched while the attribute-copied one fetched and executed in the
    // embedding page's origin. `false` = no children; the contents are built
    // separately.
    const block = model.cloneNode(false) as Element
    block.classList.remove(
      'selected-block',
      'first-block',
      'last-block',
      'selected'
    )
    if (!block.getAttribute('class')) block.removeAttribute('class')
    return block
  }

  /**
   * Can this pair of blocks be merged into one block at all?
   *
   * A list is not a paragraph: merging `<ul>` with `<p>` produces loose text as
   * a direct child of the list, and on a grid table the mark becomes a grid
   * item and shifts every `cellIndex`. Reproduced before this guard existed:
   * a Backspace joining a table and a paragraph accepted to a document with
   * the paragraph's text *gone entirely*.
   *
   * v0.5.0 refused every cross-block merge, so replacing that blanket refusal
   * with a tracked merge silently widened what the editor would attempt. The
   * guard has to live on ALL THREE paths — both keystrokes and the selection —
   * which is exactly the kind of "applied at one site, missed at five" shape
   * this subsystem keeps producing.
   */
  private canMergeBlocks(blocks: Element[]): boolean {
    return blocks.every(
      (b) =>
        !!b &&
        MERGEABLE_BLOCKS.has(b.localName) &&
        !b.classList.contains('editor-table')
    )
  }

  /**
   * Record a structural edit the brute-force way: BLOCKS OUT, BLOCKS IN.
   *
   * `blocksOut` are struck whole (`data-block-delete`, so accepting removes
   * them rather than leaving them empty) and one new block is proposed
   * (`data-block-insert`). The gesture shares one `data-change`, so
   * `acceptChanges(id)` / `rejectChanges(id)` resolve it together — one
   * keystroke is one change, the same rule paste follows. That is NOT a claim
   * that a merge is atomic with everything around it: marks already in these
   * blocks keep their own ids.
   *
   * CALLERS must have asked `canMergeBlocks` FIRST — this records, it does not
   * decide, and it does not veto. A merge is an ordinary edit: marks already in
   * these blocks keep their own ids and stay independently resolvable, because
   * privileging a structural edit over a textual one is not this feature's
   * job. What the reviewer sees is the old text and the new text; what ends up
   * in the document is their call.
   *
   * Returns the new mark and its caret; it always records something.
   */
  private trackStructuralEdit(
    blocksOut: Element[],
    gestureId?: string
  ): { ins: HTMLElement; caret: DocumentFragment } {
    defineChanges()
    // One GESTURE, one id — including when the caller already minted one for
    // the text deletion that precedes this. Without that the group is not
    // atomic, and `acceptChanges(id)` can accept the deletions while leaving
    // their replacement pending, which is not a document anyone proposed.
    const id = gestureId ?? changeId()
    const ins = document.createElement(INS_TAG)
    this.stamp(ins, id)
    ins.setAttribute(BLOCK_INSERT_ATTR, '')

    // Content first, marks second: striking the originals would otherwise put
    // a <tosi-del> inside the copy.
    const caret = this.selectable.createBounds()
    const parts = blocksOut.map((b) => this.resolvedClone(b))
    const merged = this.blockLike(blocksOut[0])
    parts.forEach((frag, i) => {
      // The caret lands at the JOIN — where the user's next keystroke belongs.
      if (i === 1) ins.appendChild(caret)
      ins.appendChild(frag)
    })
    merged.appendChild(ins)

    this.selectable.removeBounds()

    // AN EARLIER PROPOSAL IS STRUCK LIKE ANY OTHER BLOCK.
    //
    // A previous draft dropped it instead, reasoning that an intermediate
    // proposal was never in the document under review so rejecting must not
    // resurrect it. That was only safe while the removed absorption mechanism
    // re-stamped the earlier gesture into this one: dropping the block without
    // it ORPHANS the earlier change, leaving an id with a delete half and no
    // insert half — a state no gesture produces. Resolved per id, a two-merge
    // chain then lost `Alpha.` and `Beta.` from a document with nothing
    // pending, or duplicated every word.
    //
    // The lesson is the general one: removing a mechanism means re-deriving
    // what depended on it. Striking is correct without absorption, and it is
    // also the less special behaviour — an earlier proposal is content like
    // anything else.
    this.trackDeletion(blocksOut, id)

    // ANCHORED AT THE FIRST OUTGOING BLOCK, not after the last.
    //
    // The owner's rule for every block gesture is that the result belongs where
    // the block at the START of the selection was — which is also where
    // `blockLike(blocksOut[0])` takes its type from, so the two halves of
    // "which block is this" now agree instead of pointing at opposite ends.
    //
    // Honest about what this does and does not fix: once every outgoing block
    // really leaves on accept, the two anchorings are EQUIVALENT, because
    // removing blocks i..j leaves the replacement at i either way. The empty
    // `<tosi-del>` in `trackDeletion` is what fixes #3107's reproduction. This
    // is what stops the outcome DEPENDING on that — a block that declines to
    // leave (the accept sweep's caret guard is one way) now leaves its residue
    // after the merged text rather than in front of it, and the pending
    // document reads replacement-then-originals instead of putting the proposal
    // downstream of the blocks it supersedes.
    blocksOut[0].before(merged)
    return { ins, caret }
  }

  /**
   * Announce a structural refusal, and report whether the host overrode it.
   *
   * `false` means a host called `preventDefault()`. Honoured for the POLICY
   * refusals — `remove-list-item`, `merge-list-items` — where proceeding with
   * the raw edit is a coherent thing to want.
   *
   * Not honoured for `merge-blocks-not-mergeable`, which goes through
   * `refuseMerge`; there is no coherent override for a guard about valid DOM
   * that fires with tracking off. There used to be an `asUntracked` helper for
   * exactly that case, and it is gone with the contract it served: every one of
   * its three call sites was either unreachable or performed a destructive
   * no-op.
   */
  private refuseStructural(reason: string): boolean {
    const evt = new CustomEvent('structural-edit-refused', {
      bubbles: true,
      composed: true,
      cancelable: true,
      detail: { reason, author: this.changeAuthor },
    })
    // A host that calls preventDefault() is overriding the refusal.
    return this.dispatchEvent(evt)
  }

  /**
   * Stamp a change mark as this editor, this session. One address, so the five
   * that used to write these attributes by hand cannot drift again — and one of
   * them already had (`reviews/0.6.0-dx-review.md`, M-3). The rule lives in
   * `changes.ts`'s `stampMark`, beside the sanitizer it has to apply.
   */
  private stamp(el: Element, id?: string): string {
    return stampMark(el, {
      id,
      author: this.changeAuthor,
      session: this.sessionId,
    })
  }

  /** Every tracked change, in document order. */
  get changes(): TrackedChange[] {
    return changesIn(this.parts.doc)
  }

  /** Accept one change by id, or every change when given none. */
  acceptChanges(id?: string): void {
    // `undefined` means all; `''` does NOT. An empty string reaches here from
    // `row.dataset.changeId` on a row that has no id, and "resolve everything
    // in the document" is not a reasonable answer to "resolve this one".
    if (id === '') return
    const targets = this.changes.filter((c) => !id || c.id === id)
    // A whole-block deletion marks the block's CONTENTS, so accepting it
    // empties the block rather than removing it — and an empty paragraph left
    // where a deleted one used to be is not what anyone accepted.
    //
    // Only marks STAMPED as block-scoped qualify. Inferring it from "the block
    // ended up empty" deleted paragraphs nobody deleted: selecting all the
    // text of a paragraph and pressing Backspace is an inline deletion that
    // must leave the empty paragraph — and the caret inside it — standing.
    // Accepting it removed the block, took `.sel-end` with it, and left the
    // editor with no insertion point: typing inserted nothing and every
    // caret-based command silently bailed.
    const emptied = this.blocksOwnedByMarks(
      targets,
      'delete',
      BLOCK_DELETE_ATTR
    )

    for (const change of targets) acceptChange(change.element)

    for (const block of emptied) {
      // Never remove the block holding the caret, whatever else is true — the
      // same guard `deleteSelection`'s sweep already applies.
      if (
        block.isConnected &&
        !block.querySelector('.caret, .sel-end, .sel-start') &&
        blockIsEmpty(block)
      ) {
        block.remove()
      }
    }
    if (targets.length) {
      this.normalize()
      this.updateUndo('new', 'accept-changes')
    }
  }

  /**
   * The top-level blocks owned by the block-scoped marks among `targets`.
   *
   * ONE address for what was the same predicate at two — the accept sweep and
   * the reject sweep — and both got it wrong the same way. They took
   * `c.element.parentElement` and kept it only if its parent was the doc. For
   * a NESTED mark that is the wrong element: a struck intermediate proposal is
   * `<p><tosi-del data-block-delete><tosi-ins data-block-insert>…</tosi-ins></tosi-del></p>`,
   * so the insert mark's parent is the `<tosi-del>`, the `<p>` was excluded
   * from the sweep, and rejecting a chain of merges left one stray empty
   * paragraph per intermediate step — in the document and in `value`
   * (`reviews/0.6.0-remediation-rereview.md`, M-2).
   *
   * `block()` already walks to the top-level block, which is both the right
   * answer and the condition the hand-written filter was approximating.
   */
  private blocksOwnedByMarks(
    targets: TrackedChange[],
    kind: 'insert' | 'delete',
    attr: string
  ): HTMLElement[] {
    const blocks = targets
      .filter((c) => c.kind === kind && c.element.hasAttribute(attr))
      .map((c) => this.block(c.element))
      .filter((el): el is HTMLElement => el instanceof HTMLElement)
    // One block can own two marks; removing it twice is harmless but the
    // caret rescue would run against a detached block.
    return [...new Set(blocks)]
  }

  /** Reject one change by id, or every change when given none. */
  rejectChanges(id?: string): void {
    if (id === '') return
    const targets = this.changes.filter((c) => !id || c.id === id)
    // The mirror of `acceptChanges`' emptied sweep. A block-scoped INSERTION
    // proposed a whole block, so rejecting it takes the block with it —
    // removing only the mark left an empty paragraph standing where the
    // proposal had been.
    const proposed = this.blocksOwnedByMarks(
      targets,
      'insert',
      BLOCK_INSERT_ATTR
    )

    // BEFORE rejecting: `rejectChange` removes an insertion outright, and the
    // caret is inside it. Rescued after the fact there is nothing left to
    // rescue from, and an editor with no insertion point silently swallows
    // everything typed into it.
    // Rejecting an insertion REMOVES it, caret and all, so the markers have to
    // come out first — afterwards there is nothing left to take them from.
    // In place, right where the mark was: that is the position the user was
    // editing. A block-scoped proposal ALSO loses its block, and the sweep
    // below hops the caret out to a surviving block at that point.
    for (const change of targets) {
      if (change.kind !== 'insert') continue
      const mark = change.element
      for (const marker of Array.from(
        mark.querySelectorAll('.sel-start, .sel-end, .caret')
      )) {
        mark.parentNode?.insertBefore(marker, mark)
      }
    }

    for (const change of targets) rejectChange(change.element)

    for (const block of proposed) {
      // Unlike the accept sweep this block cannot be kept — it exists only
      // because the rejected change proposed it. So move the caret to a block
      // that survives rather than declining to remove it.
      if (!block.isConnected || !blockIsEmpty(block)) continue
      this.rescueCaretFrom(block)
      block.remove()
    }
    if (targets.length) {
      this.normalize()
      this.updateUndo('new', 'reject-changes')
    }
  }

  /**
   * Supply a spell checker and the editor can answer what the browser will not.
   *
   * Browsers spell-check for free and expose nothing — no count, no list, no
   * way to block a submit on unresolved errors. `spellChecker` is the missing
   * half: you provide "which of these words are wrong", the editor does
   * tokenization, marking, navigation and validity.
   *
   * ```js
   * editor.spellChecker = (words) => new Set(words.filter(w => !myDictionary.has(w)))
   * await editor.checkSpelling()
   * editor.spellingErrors.length     // 3
   * ```
   *
   * No dictionary ships with this component. Which words are real is a
   * localization question with a different answer per document, and a hunspell
   * dictionary is ~40x the size of the entire editor.
   */
  spellChecker: SpellChecker | null = null

  /**
   * Words accepted for THIS DOCUMENT only.
   *
   * Two scopes exist because they have different lifetimes, and collapsing them
   * into one set is the mistake that makes a spell checker unusable in a
   * jargon-heavy domain. A contract full of defined terms needs *this* document
   * to accept them; it does not need every later document to inherit them.
   *
   * Persist this with the document — it is part of the document's meaning, the
   * same way a footnote is.
   */
  documentWords = new Set<string>()

  /**
   * Words in the user's or organisation's dictionary, across all documents.
   *
   * Persist this with the USER, not the document. A firm's terms of art belong
   * here; one contract's party names do not.
   */
  userDictionary = new Set<string>()

  /**
   * Called when a word is accepted, so the host can persist it to whichever
   * store the scope implies.
   *
   * `handle`-prefixed, not `on`-prefixed: tosijs's element factory treats
   * `on<Event>` members as event-handler sugar, so an `onWordAccepted` that is
   * null at construction becomes a `wordaccepted` listener slot rather than the
   * callback property this is meant to be (tosijs#22). The editor deliberately does no persistence of its
   * own — it does not know where either scope lives.
   */
  handleWordAccepted:
    | ((word: string, scope: 'document' | 'dictionary') => void)
    | null = null

  /** Everything currently accepted, from either scope. */
  private get acceptedWords(): Set<string> {
    return new Set([...this.documentWords, ...this.userDictionary])
  }

  /**
   * Re-check the document and mark what the checker rejects.
   *
   * Marks are transient view state, not content: they are cleared on every
   * check and stripped from `value`, so they never reach the form value or an
   * undo snapshot.
   */
  async checkSpelling(): Promise<SpellingError[]> {
    if (!this.spellChecker) return []
    defineMisspelling()
    const errors = await runSpellCheck(
      this.parts.doc,
      this.spellChecker,
      this.acceptedWords,
      // Both synchronous phases run with the selection markers out of the
      // text. Without this a caret parked inside a word splits it, and the
      // checker is asked about half a word — which it duly reports as
      // misspelled, blocking a form submit on a correctly-spelled word.
      (fn) => this.selectable.withoutBounds(fn)
    )
    this.applySpellingValidity(errors)
    return errors
  }

  /** The current errors, in document order. The query browsers refuse. */
  get spellingErrors(): SpellingError[] {
    return Array.from(this.parts.doc.querySelectorAll(MISSPELLING_TAG)).map(
      (el) => ({ word: el.textContent || '', element: el as HTMLElement })
    )
  }

  /**
   * Accept a word and drop its marks.
   *
   * `scope: 'document'` accepts it here only; `'dictionary'` accepts it
   * everywhere. This is the resolution half of the workflow — in a jargon-heavy
   * domain the normal outcome for an unknown word is "this is a real word",
   * not "I mistyped", so accepting has to be as cheap as correcting.
   *
   * Until every flagged word is corrected or accepted, the field stays invalid.
   * That is the forcing function: unresolved spelling blocks a real form
   * submit, rather than relying on anyone to remember to look.
   */
  acceptWord(
    word: string,
    scope: 'document' | 'dictionary' = 'document'
  ): void {
    if (scope === 'dictionary') this.userDictionary.add(word)
    else this.documentWords.add(word)
    this.handleWordAccepted?.(word, scope)
    this.dropMarksFor(word)
  }

  private dropMarksFor(word: string): void {
    for (const el of this.spellingErrors) {
      if (el.word !== word) continue
      const parent = el.element.parentNode
      if (!parent) continue
      while (el.element.firstChild) {
        parent.insertBefore(el.element.firstChild, el.element)
      }
      el.element.remove()
    }
    this.parts.doc.normalize()
    this.applySpellingValidity(this.spellingErrors)
  }

  /** Remove every mark without changing the text. */
  clearSpelling(): void {
    clearMisspellings(this.parts.doc)
    this.applySpellingValidity([])
  }

  /**
   * Unresolved spelling makes the field invalid.
   *
   * This is the payoff, and it is the thing `contentEditable` cannot do: the
   * component is `formAssociated`, so an unresolved error can block a real form
   * submit instead of relying on the author to remember to check.
   */
  /**
   * Re-derive validity from the marks actually in the document.
   *
   * The invariant is that the message a form shows matches what the user can
   * SEE. Anything that adds, drops or wipes marks calls this. Newly typed
   * words are not checked until the next `checkSpelling()` — an incremental
   * checker is a separate job (TODO.md) — so this keeps validity honest
   * rather than pretending to be live.
   */
  private syncSpellingValidity(): void {
    if (!this.spellChecker && !this.internals) return
    this.applySpellingValidity(this.spellingErrors)
  }

  private applySpellingValidity(errors: SpellingError[]): void {
    if (!this.internals) return
    if (errors.length === 0) {
      this.internals.setValidity({})
      return
    }
    const first = errors[0]
    this.internals.setValidity(
      { customError: true },
      errors.length === 1
        ? `"${first.word}" may be misspelled`
        : `${errors.length} words may be misspelled, starting with "${first.word}"`,
      first.element
    )
  }

  /**
   * Sanitizer applied to pasted and dropped content, before it enters the
   * document. Replace it to use a different one:
   *
   * ```js
   * editor.sanitize = (root) => {
   *   DOMPurify.sanitize(root, {
   *     IN_PLACE: true,
   *     FORBID_TAGS: ['style'],
   *     CUSTOM_ELEMENT_HANDLING: {
   *       tagNameCheck: /^[a-z][a-z0-9]*-[a-z0-9-]*$/,
   *       attributeNameCheck: /^data-|^slot$|^dir$/,
   *     },
   *   })
   * }
   * ```
   *
   * It takes a detached ELEMENT and mutates it, rather than taking and
   * returning an HTML string, deliberately: a string signature would force a
   * serialize-and-reparse round trip, and that round trip is where mutation
   * XSS lives — markup that is inert when parsed once can become executable
   * when re-parsed from its own serialization. DOMPurify's `IN_PLACE: true`
   * has the same shape for the same reason.
   *
   * The default is `sanitizeInPlace`. Setting this to a no-op disables
   * sanitization; see the security section of the README for what is and is
   * not covered.
   */
  sanitize: (root: Element) => void = sanitizeInPlace

  content = [
    slot({
      name: 'menubar',
      part: 'menubar',
    }),
    slot({
      name: 'toolbar',
      part: 'toolbar',
    }),
    div({
      part: 'doc',
      tabindex: '0',
    }),
    // Painted over the document, never inside it. A child of [part="doc"] would
    // be styled as a document BLOCK and would show up in selectedBlocks(),
    // block() and arrow navigation.
    elements.input({ part: 'caret', class: 'caret-paint' }),
    div({ part: 'edgeStart', class: 'selection-edge -start' }),
    div({ part: 'edgeEnd', class: 'selection-edge -end' }),
  ]

  formResetCallback() {
    this.value = ''
  }

  /*
  A custom element's connectedCallback runs on EVERY insertion, and ALL of this
  used to be in it, written as if it were a constructor. So moving the editor —
  a tabbed panel that re-parents its panes, a drag-to-reorder list, an
  `appendChild` onto a different container — ran the whole of it again: a second
  `Selectable` over the same document, a second bounds pair appended to the
  first block, a second `.touch-affordances` div appended to the doc, a second
  lozenge in the shadow root, and a second `updateUndo('init')` that threw the
  undo history away. None of the first set was removed, so `value` grew by ~750
  characters per move and the editor saved its own UI into the host's content
  (board #4737).

  Two details made it worse than the growth. `docHTML` detaches
  `this.touchAffordances`, which by then named the NEWEST div — so every earlier
  one serialized into `value`, which is exactly the leak the lozenge was moved
  out of the doc to fix, arriving by another route. And the initial-bounds query
  (`p,h1,…,div,…`) matched the stale affordances DIV before any paragraph, so
  the second connect parked the caret markers inside UI chrome.

  The two jobs are separate now and the names say which is which. `build()` is
  construction and runs ONCE per element. `attach()`/`detach()` are per
  connection and must stay SYMMETRIC: everything `detach()` tears down is
  re-made by `attach()`, and anything never torn down belongs in `build()`.
  Putting a new listener or observer in `build()` because "it only needs doing
  once" is the mistake this comment exists to stop — it needs doing once per
  CONNECTION, and a moved editor has more than one.
  */
  connectedCallback(): void {
    super.connectedCallback()
    if (!this.isInitialized) this.build()
    this.attach()
  }

  disconnectedCallback(): void {
    super.disconnectedCallback()
    this.detach()
  }

  /** Build the editor's own structure. Once per element, never on a re-insert. */
  private build(): void {
    const { doc } = this.parts

    // Initialize doc content from: 1) pre-set value, 2) light DOM children
    if (doc.innerHTML === '') {
      if (this._value.trim() !== '') {
        doc.innerHTML = this._value
      } else {
        // Gather non-slotted light DOM children (those without a slot attribute)
        const lightChildren = Array.from(this.childNodes).filter(
          (n) => !(n instanceof Element && n.hasAttribute('slot'))
        )
        if (lightChildren.length > 0) {
          const frag = document.createDocumentFragment()
          for (const child of lightChildren) {
            frag.appendChild(child)
          }
          doc.appendChild(frag)
        }
      }
    }

    this.isInitialized = true

    // Set up selection system
    this.selectable = new Selectable(doc)
    this.selectable.stickySelection = this.pendingStickySelection

    // Add initial bounds
    const firstP =
      doc.querySelector('p,h1,h2,h3,h4,h5,h6,div,blockquote,pre') ||
      doc.firstElementChild
    if (firstP) {
      firstP.appendChild(this.selectable.createBounds())
    }
    this.selectable.normalize()

    // Keyboard events — capture phase so we get Tab before the browser moves focus
    doc.addEventListener('keydown', this.handleKeydown, true)
    doc.addEventListener('keypress', this.handleKeypress)

    // Clipboard events
    doc.addEventListener('copy', this.handleCopy)
    doc.addEventListener('cut', this.handleCut)
    doc.addEventListener('paste', this.handlePaste)

    // Column resize events
    doc.addEventListener('pointerdown', this.handleResizePointerDown)
    doc.addEventListener('pointermove', this.handleResizePointerMove)
    doc.addEventListener('pointerup', this.handleResizePointerUp)

    // Touch affordances
    this.touchAffordances = document.createElement('div')
    this.touchAffordances.className =
      'touch-affordances not-selectable do-not-spanify'

    // Plain dots, no glyph: at 14px there is nothing an icon can say, and the
    // asymmetric chevrons it replaces were saying which bound they were \u2014 which
    // the dot's POSITION already says, above the line or below it.
    this.touchHandleStart = document.createElement('div')
    this.touchHandleStart.className =
      'touch-affordance touch-handle-start not-selectable do-not-spanify'
    const startIcon = document.createElement('span')
    startIcon.className = 'touch-icon'
    this.touchHandleStart.appendChild(startIcon)

    this.touchHandleEnd = document.createElement('div')
    this.touchHandleEnd.className =
      'touch-affordance touch-handle-end not-selectable do-not-spanify'
    const endIcon = document.createElement('span')
    endIcon.className = 'touch-icon'
    this.touchHandleEnd.appendChild(endIcon)

    this.touchAffordances.append(this.touchHandleStart, this.touchHandleEnd)
    doc.appendChild(this.touchAffordances)

    // The lozenge goes BESIDE the document, not inside it — the same reason the
    // caret overlay and the selection edges do, written at `content` above: a
    // child of [part="doc"] is a document block, and shows up in
    // `selectedBlocks()`, `block()` and arrow navigation. The handles have to
    // live in there because they are anchored to text that scrolls; the lozenge
    // is centred on the PAGE, so it does not.
    //
    // It also has seven text labels in it. Inside the doc element they joined
    // the document's own `textContent` — caught immediately by four unrelated
    // deletion tests reading "onetwoCutCopyPasteDeleteBoldItalicPlain", which
    // is what a consumer calling `doc.textContent` would have got too. `docHTML`
    // detaches the affordances, so `value` was clean and the leak was only in
    // the direct read.
    this.touchLozenge = this.buildLozenge()
    this.shadowRoot!.appendChild(this.touchLozenge)

    // Drag handlers for touch affordance handles.
    //
    // `pointercancel` is not optional: the gesture can be taken away by the
    // platform — an incoming call, a system edge swipe, a second finger the
    // browser decides is a pinch — and only `pointerup` was listened for. A
    // cancelled drag therefore left the `touchDrags` entry behind, after which
    // `endBoundDrag`, `despanify` and `selectionChanged` stopped running for
    // every later drag. `lostpointercapture` covers the capture being released
    // out from under us for any other reason; both run the same teardown.
    for (const handle of [this.touchHandleStart, this.touchHandleEnd]) {
      handle.addEventListener('pointerdown', this.handleAffordanceDragStart)
      handle.addEventListener('pointermove', this.handleAffordanceDragMove)
      handle.addEventListener('pointerup', this.handleAffordanceDragEnd)
      handle.addEventListener('pointercancel', this.handleAffordanceDragEnd)
      handle.addEventListener(
        'lostpointercapture',
        this.handleAffordanceDragEnd
      )
    }
    // Selection change updates undo and touch affordances
    doc.addEventListener('selectionchanged', () => {
      this.isTouchInteraction = this.selectable.touchMode
      if (!this.lozengeExpanded) {
        // Don't push undo while the lozenge's menu is open
        this.updateUndo('new', 'selectionchanged')
      }
      this.updateTouchAffordances()
    })

    // Toolbar button events — listen on host since buttons are slotted light DOM
    doc.addEventListener('click', this.handleDocClick)
    doc.addEventListener('dragstart', this.handleDragStart)
    doc.addEventListener('dragover', this.handleDragOver)
    doc.addEventListener('drop', this.handleDrop)
    doc.addEventListener('dragend', this.handleDragEnd)
    doc.setAttribute('data-drop', 'text/html;text/plain;Files;image/*')
    this.addEventListener('click', this.handleToolbarClick)
    this.addEventListener('change', this.handleToolbarChange)

    this.selectable.focusTarget = this.parts.caret
    this.selectable.onBoundsChanged = () => this.syncCaret()

    this.applyWidgets()

    // A <slot> is always :empty in CSS terms, so whether a bar has content has
    // to be reflected onto the host from assignedNodes().
    this.trackBar(this.parts.menubar as HTMLSlotElement, 'has-menubar')
    this.trackBar(this.parts.toolbar as HTMLSlotElement, 'has-toolbar')

    // Initialize undo
    this.updateUndo('init')
    this.focus()
  }

  /** Reflect whether a slot has assigned content onto the host, and keep it current */
  private trackBar(slot: HTMLSlotElement, attribute: string): void {
    const sync = () =>
      this.toggleAttribute(
        attribute,
        slot.assignedNodes({ flatten: true }).length > 0
      )
    slot.addEventListener('slotchange', sync)
    sync()
  }

  /**
   * Populate the built-in toolbar/menubar named by the `widgets` attribute.
   * Anything the author slotted themselves wins — this only fills an empty bar.
   */
  private applyWidgets(): void {
    const preset = this.widgets
    if (preset !== 'default' && preset !== 'minimal') return
    if (this.querySelector('[slot="toolbar"], [slot="menubar"]')) return

    if (preset === 'default') {
      for (const menu of defaultMenubar(this)) {
        this.appendChild(menu)
      }
      if (this.localized) {
        this.appendChild(localePickerWidget())
      }
    }
    for (const widget of preset === 'minimal'
      ? minimalToolbar()
      : defaultToolbar()) {
      widget.setAttribute('slot', 'toolbar')
      this.appendChild(widget)
    }
  }

  /**
   * Wire the editor to the document it is now in. Once per CONNECTION, so
   * everything here is either idempotent or re-made from scratch.
   */
  private attach(): void {
    // `destroy()`'s inverse, on the Selectable built in `build()`. Re-attaching
    // rather than constructing a second one is the whole point: a new
    // Selectable over the same doc left the old one's listeners live and its
    // bounds markers in the text.
    this.selectable.attach()

    this.syncCaret()

    // The overlay is positioned in VIEWPORT coordinates, so anything that moves
    // the text without changing the bounds strands it — scrolling the document
    // left the caret painted where the text used to be. Neither of these fires
    // onBoundsChanged, so they have to repaint it themselves.
    // The overlay and the touch affordances are DERIVED VIEWS: they hold no
    // state, they measure the document and repaint. So they must be driven by
    // every signal that moves text, not recomputed after the actions we happen
    // to think of — that is what stranded the caret on scroll, and froze it at
    // a stale position before that. ResizeObserver catches the rest: container
    // resizes, a late font load, and the padding transition under the touch
    // affordances (measured: 5 callbacks across that 0.15s transition, so the
    // affordances track it continuously instead of waiting a guessed 160ms —
    // that count was measured in a HEIGHT-CONSTRAINED host; see the two
    // observations below for why the box being watched matters).
    // Capture phase: `scroll` does not bubble, so a bubble-phase listener on
    // the doc would miss any scrollable element INSIDE it (a wide table, a
    // code block). Nothing scrolls in there today; this keeps it true later.
    this.parts.doc.addEventListener('scroll', this.handleGeometryChange, {
      capture: true,
      passive: true,
    })
    window.addEventListener('resize', this.handleGeometryChange, {
      passive: true,
    })
    this.geometryObserver = new ResizeObserver(this.handleGeometryChange)
    // TWO observations, because which box changes depends on the host's layout
    // and the documented default is the one the content-box alone misses:
    //   height-constrained host -> padding shrinks the doc's CONTENT box
    //   auto-height host        -> padding grows the BORDER box and the host
    //                              with it, leaving the content box unchanged
    // Observing only the content box worked in the project's own examples
    // solely because the site config forces `height: 100%`; in the README's
    // markup the observer never fired and the touch affordances stranded.
    // Re-observing the SAME element would replace the first observation, so
    // these must be two different elements.
    this.geometryObserver.observe(this.parts.doc, { box: 'content-box' })
    this.geometryObserver.observe(this, { box: 'border-box' })
  }

  /** Undo `attach()`. Every line here has its pair above. */
  private detach(): void {
    this.selectable?.destroy()
    this.parts?.doc?.removeEventListener('scroll', this.handleGeometryChange, {
      capture: true,
    })
    window.removeEventListener('resize', this.handleGeometryChange)
    this.geometryObserver?.disconnect()
  }

  private geometryObserver: ResizeObserver | null = null

  /**
   * Repaint everything positioned over the document.
   *
   * Deliberately NOT coalesced with requestAnimationFrame. Measured: one
   * repaint costs 0.015ms — 0.09% of a frame — and the browser already
   * delivers scroll at most once per frame (60 events across 60 frames). So
   * rAF bought no work reduction and cost a frame of latency, which shows up
   * as the caret trailing the text while scrolling.
   */
  private handleGeometryChange = (): void => {
    this.syncCaret()
    if (this.touchAffordances?.style.display === 'block') {
      this.positionAffordances()
    }
  }

  /**
   * Position the caret (and, for an expanded selection, its two edges) over the
   * document from the inert markers' rects. Nothing here is in the text, so
   * nothing here can change how the text is shaped.
   */
  /**
   * Where a bound marker is on screen.
   *
   * The markers are styled `display: contents` so they generate NO BOX — an
   * inline box between two characters changed the line it sat in (in WebKit an
   * empty marker with `font-size: 0` grew the paragraph by ~5px and shifted
   * every block after it). With no box their own getBoundingClientRect() is
   * meaningless, so position comes from the caret geometry beside them.
   */
  private markerRect(marker: Element): {
    left: number
    top: number
    right: number
    bottom: number
    width: number
    height: number
  } {
    const geometry = caretGeometryAt(marker, this.parts.doc)
    if (geometry) {
      return {
        left: geometry.left,
        top: geometry.top,
        right: geometry.left,
        bottom: geometry.top + geometry.height,
        width: 0,
        height: geometry.height,
      }
    }
    return marker.getBoundingClientRect()
  }

  private syncCaret(): void {
    const caret = this.parts.caret as HTMLElement
    const startEdge = this.parts.edgeStart as HTMLElement
    const endEdge = this.parts.edgeEnd as HTMLElement
    const doc = this.parts.doc
    const start = doc.querySelector('.sel-start')
    const end = doc.querySelector('.sel-end')
    const anchor = end || start
    const collapsed = doc.querySelector('.selected') === null

    const host = this.getBoundingClientRect()
    const view = doc.getBoundingClientRect()
    // An absolutely positioned child resolves against the containing block's
    // PADDING box, but getBoundingClientRect() gives the BORDER box — so the
    // host's border has to come out or every overlay sits one border-width
    // down and to the right of the caret it is meant to mark.
    const hostStyle = getComputedStyle(this)
    const insetTop = host.top + parseFloat(hostStyle.borderTopWidth || '0')
    const insetLeft = host.left + parseFloat(hostStyle.borderLeftWidth || '0')
    const place = (el: HTMLElement, marker: Element | null): void => {
      if (!marker) {
        el.style.display = 'none'
        return
      }
      // The marker is an empty element: its own rect is 0x0, and the previous
      // fallback to the PARENT's rect gave the height of the whole block, so
      // the caret painted several lines tall and offset from its line.
      const geometry = caretGeometryAt(marker, doc)
      if (!geometry) {
        el.style.display = 'none'
        return
      }
      // A marker scrolled out of the document must not paint over the chrome
      if (
        geometry.top + geometry.height < view.top ||
        geometry.top > view.bottom
      ) {
        el.style.display = 'none'
        return
      }
      el.style.display = 'block'
      el.style.left = `${geometry.left - insetLeft}px`
      el.style.top = `${geometry.top - insetTop}px`
      el.style.height = `${geometry.height}px`
    }

    place(caret, anchor)
    caret.classList.toggle('-collapsed', collapsed)
    // Expanded selections keep their edges distinguishable; a collapsed one is
    // just a caret, and should look like one.
    place(startEdge, collapsed ? null : start)
    place(endEdge, collapsed ? null : end)
  }

  /** Get the editing context for commands */
  private getContext(): EditableContext {
    return {
      root: this.parts.doc,
      selectable: this.selectable,
      commands: this.commands,
      find: (sel) => this.parts.doc.querySelector(sel),
      findAll: (sel) => Array.from(this.parts.doc.querySelectorAll(sel)),
      selectedLeafNodes: () => this.selectedLeafNodes(),
      selectedBlocks: () => this.selectedBlocks(),
      insertionPoint: () => this.insertionPoint(),
      block: (node) => this.block(node),
      normalize: () => this.normalize(),
      focus: () => this.focus(),
      updateUndo: (cmd, reason) => this.updateUndo(cmd, reason),
      removeNode: (node) => this.removeNode(node),
      refuseStructural: (reason) => this.refuseStructural(reason),
      tracksChanges: () => this.trackChanges,
    }
  }

  /** Execute a command string */
  doCommand(commandString: string): void {
    executeCommand(this.getContext(), commandString)
  }

  /**
   * Run one command with pre-separated arguments.
   *
   * Use this whenever an argument is a runtime value (a URL, a filename): the
   * string form splits on `;` and whitespace, so those values can inject a
   * second command — and a data URI contains `;` by spec.
   */
  doCommandWith(name: string, ...args: string[]): void {
    runCommand(this.getContext(), name, ...args)
  }

  focus(): void {
    this.selectable?.focus()
  }

  normalize(): void {
    this.selectable?.normalize()
  }

  /** Get all leaf nodes in the current selection */
  selectedLeafNodes(): Node[] {
    return leafNodes(this.parts.doc).filter((node) => {
      const parent = node.parentElement
      return parent?.closest('.selected') !== null
    })
  }

  /** Get the selected blocks */
  selectedBlocks(): Element[] {
    return Array.from(this.parts.doc.querySelectorAll('.selected-block'))
  }

  /**
   * The caret marker, if the doc has one.
   *
   * This selected `input.caret` until the markers stopped being `<input>`
   * elements, after which it matched nothing and returned null forever —
   * silently disabling every command that inserts at the caret
   * (insertFootnote, insertTable, insertImage, setLink and the rest), because
   * they all bail on a null insertion point.
   */
  insertionPoint(): HTMLElement | null {
    return this.parts.doc.querySelector('.sel-end')
  }

  /** Get the top-level block containing a node */
  block(node: Node): Element | null {
    let current: Node | null = node
    while (current && current.parentNode !== this.parts.doc) {
      current = current.parentNode
    }
    return current instanceof Element ? current : null
  }

  /** Find the table cell containing the caret, if any */
  private caretCell(): HTMLElement | null {
    const ip = this.insertionPoint()
    return ip ? cellOf(ip) : null
  }

  /** Find the list item (<li> in a non-table <ul>/<ol>) containing a node, or null */
  private listItemOf(node: Node): HTMLElement | null {
    let current: Node | null = node
    while (current && current !== this.parts.doc) {
      if (
        current instanceof Element &&
        current.tagName === 'LI' &&
        current.parentElement &&
        (current.parentElement.tagName === 'UL' ||
          current.parentElement.tagName === 'OL') &&
        !current.parentElement.classList.contains('editor-table')
      ) {
        return current as HTMLElement
      }
      current = current.parentNode
    }
    return null
  }

  /** Move the caret (bounds) into a cell, selecting all content */
  private moveCaretToCell(cell: HTMLElement): void {
    this.selectable.unmark()
    this.selectable.removeBounds()
    // Use the real factory, not a hand-rolled pair. These were `<input>`
    // elements, the last ones left after the markers became spans, so
    // Tab/arrow navigation through a table wrote two empty form controls into
    // the document — and from there into `value`, the form value and every
    // undo snapshot. `display: contents` computes to `none` on a replaced
    // element, so nothing rendered and nothing caught it.
    const bounds = this.selectable.createBounds()
    const end = bounds.lastChild as HTMLElement
    const start = bounds.firstChild as HTMLElement
    cell.insertBefore(start, cell.firstChild)
    cell.appendChild(end)
    this.selectable.normalize()
    this.selectable.markBounds()
    this.selectable.selectionChanged()
  }

  /** Insert a new row above the current cell and move caret into it */
  private tableMoveUp(cell: HTMLElement): void {
    const table = tableOf(cell)
    if (!table) return
    const colCount = getColumnCount(table)
    const row = rowOfCell(cell, colCount)
    const rowCells = getCellsInRow(table, row, colCount)
    const firstRowCell = rowCells[0]
    for (let c = 0; c < colCount; c++) {
      firstRowCell.before(createCell())
    }
    const newAbove = cellAbove(cell)
    if (newAbove) this.moveCaretToCell(newAbove)
    this.updateUndo('new')
  }

  /** Insert a new row below the current cell and move caret into it */
  private tableMoveDown(cell: HTMLElement): void {
    const table = tableOf(cell)
    if (!table) return
    const colCount = getColumnCount(table)
    const row = rowOfCell(cell, colCount)
    const rowCells = getCellsInRow(table, row, colCount)
    const lastRowCell = rowCells[rowCells.length - 1]
    for (let c = 0; c < colCount; c++) {
      lastRowCell.after(createCell())
    }
    const newBelow = cellBelow(cell)
    if (newBelow) this.moveCaretToCell(newBelow)
    this.updateUndo('new')
  }

  /** Exit the table, placing the caret in the block before or after it */
  private exitTable(cell: HTMLElement, direction: 'before' | 'after'): void {
    const table = tableOf(cell)
    if (!table) return
    const tableBlock = this.block(table)
    if (!tableBlock) return

    const sibling =
      direction === 'before'
        ? tableBlock.previousElementSibling
        : tableBlock.nextElementSibling

    if (sibling) {
      this.selectable.unmark()
      this.selectable.removeBounds()
      if (direction === 'before') {
        sibling.appendChild(this.selectable.createBounds())
      } else {
        sibling.insertBefore(this.selectable.createBounds(), sibling.firstChild)
      }
      this.selectable.normalize()
      this.selectable.markBounds()
      this.selectable.selectionChanged()
    } else {
      // No sibling — create a new paragraph
      const p = document.createElement('p')
      p.textContent = '\u00A0'
      if (direction === 'before') {
        tableBlock.before(p)
      } else {
        tableBlock.after(p)
      }
      this.selectable.unmark()
      this.selectable.removeBounds()
      p.appendChild(this.selectable.createBounds())
      this.selectable.normalize()
      this.selectable.markBounds()
      this.selectable.selectionChanged()
      this.updateUndo('new')
    }
  }

  /** Split a list item at the caret, creating a new <li> after it.
   *  If the item is empty, exit the list instead (convert to <p>). */
  private splitListItem(li: HTMLElement): void {
    const ip = this.insertionPoint()
    if (!ip) return

    const list = li.parentElement
    if (!list) return

    // If the <li> is empty (just whitespace/nbsp), exit the list
    const textContent = li.textContent?.replace(/\u00A0/g, '').trim()
    if (!textContent) {
      // Convert this <li> to a <p> after the list
      const p = document.createElement('p')
      p.textContent = '\u00A0'
      // Move bounds into the new paragraph
      this.selectable.removeBounds()
      p.appendChild(this.selectable.createBounds())

      // If this is the only <li>, remove the entire list
      if (list.children.length <= 1) {
        list.after(p)
        list.remove()
      } else if (!li.previousElementSibling) {
        // First item — put <p> before the list
        list.before(p)
        li.remove()
      } else if (!li.nextElementSibling) {
        // Last item — put <p> after the list
        list.after(p)
        li.remove()
      } else {
        // Middle item — split the list in two
        const newList = document.createElement(list.tagName)
        let sibling: Element | null = li.nextElementSibling
        while (sibling) {
          const next: Element | null = sibling.nextElementSibling
          newList.appendChild(sibling)
          sibling = next
        }
        list.after(p)
        p.after(newList)
        li.remove()
      }

      this.selectable.normalize()
      this.selectable.markBounds()
      this.updateUndo('new')
      return
    }

    // Split the <li>: create a new <li> and move content after the caret into it
    const newLi = document.createElement('li')
    let node: Node | null = ip.nextSibling
    while (node) {
      const next: Node | null = node.nextSibling
      newLi.appendChild(node)
      node = next
    }

    // Move the caret markers into the new <li>
    const selStart = li.querySelector('.sel-start')
    const selEnd = li.querySelector('.sel-end')
    if (selEnd) newLi.insertBefore(selEnd, newLi.firstChild)
    if (selStart) newLi.insertBefore(selStart, newLi.firstChild)

    // Ensure neither <li> is empty
    if (!newLi.textContent?.trim()) {
      const placeholder = document.createTextNode('\u00A0')
      if (selStart) selStart.before(placeholder)
      else newLi.appendChild(placeholder)
    }
    if (!li.textContent?.trim()) {
      li.appendChild(document.createTextNode('\u00A0'))
    }

    li.after(newLi)
    this.selectable.markBounds()
    this.updateUndo('new')
  }

  /** Check if a list item is effectively empty (only whitespace/nbsp/bounds) */
  private isListItemEmpty(li: HTMLElement): boolean {
    return !li.textContent?.replace(/\u00A0/g, '').trim()
  }

  /** Remove a list item, merging with previous <li> or exiting the list */
  private removeListItem(li: HTMLElement): void {
    const list = li.parentElement
    if (!list) return
    // Merging a list item into its neighbour, or promoting it out of the list,
    // deletes a paragraph break. See `refusesStructuralDelete`.
    if (
      this.refusesStructuralDelete &&
      this.refuseStructural('remove-list-item')
    ) {
      return
    }

    const prevLi = li.previousElementSibling
    if (prevLi && prevLi.tagName === 'LI') {
      // Merge this <li>'s content into the previous <li>
      while (li.firstChild) {
        prevLi.appendChild(li.firstChild)
      }
      li.remove()
    } else {
      // First <li> — convert to <p> before the list
      const p = document.createElement('p')
      while (li.firstChild) {
        p.appendChild(li.firstChild)
      }
      list.before(p)
      li.remove()
      if (list.children.length === 0) {
        list.remove()
      }
    }
    this.normalize()
    this.selectable.markBounds()
    this.updateUndo('new')
  }

  /** Backspace inside a list item: delete within the <li>, or merge with previous <li> */
  private listBackspace(li: HTMLElement): void {
    if (!this.deleteSelection()) {
      const ip = this.insertionPoint()
      if (!ip) return

      // If item is empty, remove it immediately
      if (this.isListItemEmpty(li)) {
        this.removeListItem(li)
        return
      }

      const prev = this.deletionTarget(ip, li, 'back')
      if (prev) {
        // There's content before the caret in this <li> — delete it normally
        if (prev.nodeType === 3 && (prev.textContent || '').length > 1) {
          this.deleteEdgeCharacter(prev as Text, 'end')
        } else {
          const top = topSingleParentAncestor(prev)
          if (li.contains(top)) this.removeNode(top)
        }
        this.normalize()
        this.updateUndo()
      } else {
        // At start of <li> — merge with previous <li> or exit list
        this.removeListItem(li)
      }
    }
  }

  /** Forward delete inside a list item: delete within the <li>, or merge with next <li> */
  private listForwardDelete(li: HTMLElement): void {
    if (!this.deleteSelection()) {
      const ip = this.insertionPoint()
      if (!ip) return

      const next = this.deletionTarget(ip, li, 'forward')
      if (next) {
        // There's content after the caret in this <li> — delete it normally
        if (next.nodeType === 3 && (next.textContent || '').length > 1) {
          this.deleteEdgeCharacter(next as Text, 'start')
        } else {
          const top = topSingleParentAncestor(next)
          if (li.contains(top)) this.removeNode(top)
        }
        this.normalize()
        this.updateUndo()
      } else {
        // At end of <li> — merge next <li> into this one
        const nextLi = li.nextElementSibling
        if (
          nextLi &&
          nextLi.tagName === 'LI' &&
          (!this.refusesStructuralDelete ||
            !this.refuseStructural('merge-list-items'))
        ) {
          while (nextLi.firstChild) {
            li.appendChild(nextLi.firstChild)
          }
          nextLi.remove()
          this.normalize()
          this.selectable.markBounds()
          this.updateUndo('new')
        }
        // If last <li>, do nothing (don't escape the list)
      }
    }
  }

  /** Group spanified characters by visual line (rounded top value) */
  private groupByLine(spans: Element[]): Element[][] {
    const lineMap = new Map<number, Element[]>()
    for (const span of spans) {
      const rect = span.getBoundingClientRect()
      const top = Math.round(rect.top)
      let line = lineMap.get(top)
      if (!line) {
        line = []
        lineMap.set(top, line)
      }
      line.push(span)
    }
    // Sort by top position, return as array of lines
    const sortedKeys = Array.from(lineMap.keys()).sort((a, b) => a - b)
    return sortedKeys.map((k) => lineMap.get(k)!)
  }

  /** Find the spanified char on a line closest to targetX */
  private closestCharOnLine(line: Element[], targetX: number): Element {
    let best = line[0]
    let bestDist = Infinity
    for (const span of line) {
      const rect = span.getBoundingClientRect()
      const mid = rect.left + rect.width / 2
      const dist = Math.abs(mid - targetX)
      if (dist < bestDist) {
        bestDist = dist
        best = span
      }
    }
    return best
  }

  /** Position bounds at a spanified character, then despanify the block */
  private positionAtSpanChar(
    span: Element,
    targetX: number,
    extendSelection: boolean,
    blockToDespanify: Element
  ): void {
    // Place bounds while spans still exist in the DOM
    const rect = span.getBoundingClientRect()
    const start = this.selectable.find('.sel-start')
    const end = this.selectable.find('.sel-end')
    if (!start || !end) return

    if (targetX < rect.left + rect.width / 2) {
      span.before(end)
    } else {
      span.after(end)
    }
    if (!extendSelection) {
      end.parentNode?.insertBefore(start, end)
    }
    // Despanify, then mark selection
    spanify(blockToDespanify, false)
    this.selectable.markBounds()
    this.focus()
  }

  /** Move caret up or down by visual line */
  private moveVertical(
    direction: 'up' | 'down',
    extendSelection: boolean
  ): void {
    const ip = this.insertionPoint()
    if (!ip) return

    const currentBlock = this.block(ip)
    if (!currentBlock) return

    // Determine sticky X: capture on first vertical move, reuse on subsequent ones
    const isConsecutiveVertical = this.lastKey === 38 || this.lastKey === 40
    if (!isConsecutiveVertical) {
      const caretRect = this.markerRect(ip)
      this.lastCursorX = caretRect.left
    }
    const targetX = this.lastCursorX

    // When inside a list item, use the <li> as the container for spanification
    // instead of the whole <ul>/<ol> block
    const li = this.listItemOf(ip)
    const container = li || currentBlock

    // Spanify current container to get character positions
    spanify(container, true)
    const spans = Array.from(container.querySelectorAll('.spanified'))

    if (spans.length > 0) {
      const lines = this.groupByLine(spans)
      const caretRect = this.markerRect(ip)
      const caretTop = Math.round(caretRect.top)

      // Find which line the caret is on (nearest by top)
      let currentLineIdx = 0
      let bestDist = Infinity
      for (let i = 0; i < lines.length; i++) {
        const lineTop = Math.round(lines[i][0].getBoundingClientRect().top)
        const dist = Math.abs(lineTop - caretTop)
        if (dist < bestDist) {
          bestDist = dist
          currentLineIdx = i
        }
      }

      const targetLineIdx =
        direction === 'up' ? currentLineIdx - 1 : currentLineIdx + 1

      if (targetLineIdx >= 0 && targetLineIdx < lines.length) {
        // Target line is within this container
        const targetChar = this.closestCharOnLine(lines[targetLineIdx], targetX)
        this.positionAtSpanChar(targetChar, targetX, extendSelection, container)
        return
      }
    }

    // Target line is outside this container
    spanify(container, false)

    if (li) {
      // Inside a list: move to adjacent <li> sibling, or exit the list
      const siblingLi =
        direction === 'up' ? li.previousElementSibling : li.nextElementSibling

      if (siblingLi && siblingLi.tagName === 'LI') {
        // Move to adjacent list item
        spanify(siblingLi, true)
        const siblingSpans = Array.from(
          siblingLi.querySelectorAll('.spanified')
        )

        if (siblingSpans.length === 0) {
          spanify(siblingLi, false)
          this.moveCaretToEmptyContainer(siblingLi, direction, extendSelection)
          return
        }

        const siblingLines = this.groupByLine(siblingSpans)
        const targetLine =
          direction === 'up'
            ? siblingLines[siblingLines.length - 1]
            : siblingLines[0]
        const targetChar = this.closestCharOnLine(targetLine, targetX)
        this.positionAtSpanChar(targetChar, targetX, extendSelection, siblingLi)
        return
      }

      // No sibling <li> — exit the list to adjacent block
      const sibling =
        direction === 'up'
          ? currentBlock.previousElementSibling
          : currentBlock.nextElementSibling

      if (!sibling) return
      this.moveVerticalToBlock(sibling, direction, targetX, extendSelection)
      return
    }

    // Not in a list: move to adjacent block
    const sibling =
      direction === 'up'
        ? currentBlock.previousElementSibling
        : currentBlock.nextElementSibling

    if (!sibling) return
    this.moveVerticalToBlock(sibling, direction, targetX, extendSelection)
  }

  /** Move caret into an empty container (no spanifiable content) */
  private moveCaretToEmptyContainer(
    container: Element,
    direction: 'up' | 'down',
    extendSelection: boolean
  ): void {
    const start = this.selectable.find('.sel-start')
    const end = this.selectable.find('.sel-end')
    if (!start || !end) return

    if (direction === 'up') {
      container.appendChild(end)
    } else {
      container.insertBefore(end, container.firstChild)
    }
    if (!extendSelection) {
      end.parentNode?.insertBefore(start, end)
    }
    this.selectable.markBounds()
    this.focus()
  }

  /** Move caret vertically into a sibling block, handling lists and regular blocks */
  private moveVerticalToBlock(
    sibling: Element,
    direction: 'up' | 'down',
    targetX: number,
    extendSelection: boolean
  ): void {
    // If sibling is a list, enter its first/last <li>
    const isList =
      (sibling.tagName === 'UL' || sibling.tagName === 'OL') &&
      !sibling.classList.contains('editor-table')
    const targetContainer = isList
      ? (direction === 'up'
          ? sibling.querySelector(':scope > li:last-child')
          : sibling.querySelector(':scope > li:first-child')) || sibling
      : sibling

    spanify(targetContainer, true)
    const siblingSpans = Array.from(
      targetContainer.querySelectorAll('.spanified')
    )

    if (siblingSpans.length === 0) {
      spanify(targetContainer, false)
      this.moveCaretToEmptyContainer(
        targetContainer,
        direction,
        extendSelection
      )
      return
    }

    const siblingLines = this.groupByLine(siblingSpans)
    const targetLine =
      direction === 'up'
        ? siblingLines[siblingLines.length - 1]
        : siblingLines[0]

    const targetChar = this.closestCharOnLine(targetLine, targetX)
    this.positionAtSpanChar(
      targetChar,
      targetX,
      extendSelection,
      targetContainer
    )
  }

  /** Insert a character at the caret */
  private contentKey(key: string): void {
    if (!this.insertionPoint()) return
    // Open or stay inside a tracked insertion BEFORE the isolate logic, so the
    // caret the isolate moves is already the one inside the change.
    this.enterInsertion()
    this.isolateForTyping(key)
    // The caret may have moved into a fresh isolate, so re-read it
    const ip = this.insertionPoint()
    if (ip) {
      ip.before(document.createTextNode(key))
      this.normalize()
      this.updateUndo()
    }
  }

  /**
   * Typing left-to-right into a right-to-left block (or the reverse) put the
   * caret on the wrong side of the line. The caret is an element, and bidi
   * treats an empty inline as a NEUTRAL — so it resolves to the BLOCK's base
   * direction rather than to the run being typed, and lands at the far end.
   *
   * We own the caret, so we do not have to guess: when the typed character
   * disagrees with the block, put the run AND the caret inside a directional
   * isolate. The caret is then a neutral among characters of its own run and
   * resolves with them, and the run itself renders correctly too — the same
   * bug class as an un-isolated URL inside an RTL paragraph.
   *
   * Returns the isolate in force, or null when none is needed.
   */
  private isolateForTyping(key: string): HTMLElement | null {
    const ip = this.insertionPoint()
    const keyDirection = strongDirection(key)
    // Neutral characters (space, punctuation, digits) take the run they land in
    if (!ip || !keyDirection) return null

    const block = this.block(ip)
    if (!block) return null
    const blockDirection =
      block.getAttribute('dir') ?? (getComputedStyle(block).direction || 'ltr')
    if (keyDirection === blockDirection) return null

    // Extend the isolate we are already in rather than making one per keystroke
    const parent = ip.parentElement
    if (parent?.dataset.bidiRun === keyDirection) return parent

    const isolate = document.createElement('span')
    isolate.dataset.bidiRun = keyDirection
    isolate.setAttribute('dir', keyDirection)
    ip.parentNode?.insertBefore(isolate, ip)
    isolate.appendChild(ip)
    return isolate
  }

  /**
   * Refuse a cross-block gesture whose blocks cannot become one block.
   *
   * ONE address, called from both keystroke paths. The previous version was a
   * 17-line block meant to be pasted into each — and it went into `backspace()`
   * TWICE and `forwardDelete()` not at all, so three Delete presses still
   * destroyed a grid table in the untracked default while the commit message
   * said both paths were covered. `grep -c` returned 2 and I read it as one per
   * path; counting occurrences is not verifying placement.
   *
   * It gates the WHOLE gesture, not just the merge: with the check on the merge
   * alone the character deletion ran first, so a refused merge still ate a
   * character of the neighbouring block, unbounded, with no event to observe.
   */
  private refuseIfUnmergeable(a: Element | null, b: Element | null): boolean {
    if (!a || !b || a === b) return false
    if (this.canMergeBlocks([a, b])) return false
    this.refuseMerge()
    return true
  }

  /**
   * Announce an unmergeable-blocks refusal. **Not overridable**, and the
   * dispatch result is deliberately discarded.
   *
   * `merge-blocks-not-mergeable` is the one refusal about VALID DOM rather than
   * review policy — merging a list or a grid table puts loose text directly
   * inside a `<ul>`, or turns a mark into a grid item and shifts every
   * `cellIndex`. It fires with `trackChanges` OFF as well, where "perform it
   * untracked" means nothing, which is what settles the question: there is no
   * coherent thing for an override to do. The other refusals
   * (`remove-list-item`, `merge-list-items`) are policy and stay overridable
   * through `refuseStructural` directly.
   *
   * It was ACCIDENTALLY non-overridable before, which is worse than either
   * answer: `refuseIfUnmergeable` discarded `refuseStructural`'s return and the
   * only code that read it — an inner `canMergeBlocks` branch — had become
   * unreachable, because by the time it ran the guard had already proved the
   * pair mergeable. So a reader checking "is the override honoured?" found code
   * that honoured it and never learned it could not run, while README promised
   * `preventDefault()` performed the edit untracked
   * (`reviews/0.6.0-pre-release.md`, M-1).
   */
  private refuseMerge(): void {
    this.refuseStructural('merge-blocks-not-mergeable')
  }

  /**
   * Record a cross-block merge: both blocks out, one merged block in.
   *
   * `earlier` and `later` are in DOCUMENT order, which the callers have to fix
   * because Backspace looks back and Delete looks forward. One address for the
   * two keystroke paths: they each carried a copy of this, identical down to
   * the comments and differing only in the order of that pair — and the
   * previous generation of that same paste is what put a guard into
   * `backspace()` twice and `forwardDelete()` not at all.
   */
  /**
   * The UNTRACKED cross-block gesture: delete the paragraph break, and nothing
   * else.
   *
   * "And nothing else" is the fix. Both keystroke paths used to delete a
   * CHARACTER first and then merge, so `<p>one</p><p>two</p>` + Backspace at
   * the start of `two` produced **"ontwo"** and Delete at the end of `one`
   * produced **"onewo"** — silent content loss on the shipped default path with
   * the commonest keystroke in a text editor. The tracked path was correct on
   * the identical DOM, because it returns before the character deletion.
   *
   * The rule was already written down one comment above the bug: a deletion
   * that crosses a block boundary deletes a paragraph BREAK, not a character.
   * It had been applied to the REFUSED case (by hoisting `refuseIfUnmergeable`)
   * and never to the allowed one. (`reviews/0.6.0-remediation-rereview.md`,
   * B-1 — pre-existing, found in triage, covered by no test.)
   *
   * Element content follows the same rule: Backspace at the start of a
   * paragraph whose predecessor ends in an `<img>` merges the paragraphs, it
   * does not eat the image.
   */
  private mergeBlocksRaw(earlier: Element, later: Element): void {
    while (later.firstChild) earlier.appendChild(later.firstChild)
    later.remove()
  }

  /**
   * Should this gesture be RECORDED structurally, or refused?
   *
   * One address, so the four dispatch sites cannot disagree — which is the
   * failure this release spent five rounds on. `reason` is the 0.5.x refusal
   * string for the gesture, so a host's existing handler keeps working.
   */
  private mayTrackStructurally(reason: string): boolean {
    if (this.trackStructuralEdits) return true
    this.refuseStructural(reason)
    return false
  }

  private mergeBlocksTracked(earlier: Element, later: Element): void {
    this.trackStructuralEdit([earlier, later])
    this.normalize()
    this.focus()
    this.updateUndo('new', 'merge-blocks')
  }

  /**
   * The nearest sibling block in `direction`, skipping this editor's own chrome.
   *
   * The affordance div is a sibling of every block, not a descendant of one, so
   * a naive `previousElementSibling`/`nextElementSibling` finds UI furniture —
   * and did: it parked the caret inside `.touch-affordances`, where
   * `insertionPoint()` still answers non-null and the next keystroke builds
   * text into chrome. Extracted from `rescueCaretFrom`, which had the only
   * copy, before adding a second caller.
   */
  private siblingBlock(
    block: Element,
    direction: 'back' | 'forward'
  ): Element | null {
    const step = (el: Element): Element | null =>
      direction === 'back' ? el.previousElementSibling : el.nextElementSibling
    let el = step(block)
    while (
      el &&
      (el.classList.contains('not-selectable') ||
        el.classList.contains('do-not-spanify'))
    ) {
      el = step(el)
    }
    return el
  }

  /** Delete the character before the caret */
  private backspace(): void {
    if (!this.deleteSelection()) {
      const ip = this.insertionPoint()
      if (!ip) return

      const node = this.deletionTarget(ip, this.parts.doc, 'back')
      if (!node) return

      const caretBlock = this.block(ip)
      const deletionBlock = this.block(node)

      // A deletion that crosses a block boundary deletes a paragraph BREAK, not
      // a character, and a change mark wraps content. ASK FIRST, BEFORE
      // ANYTHING MOVES, and gate the WHOLE gesture: with the check on the merge
      // alone the character deletion ran first, so a refused merge still ate a
      // character of the neighbouring block, unbounded, with no event to
      // observe. The refusal is final — see `refuseMerge`.
      const crossesBlocks = !!(
        deletionBlock &&
        caretBlock &&
        deletionBlock !== caretBlock
      )

      if (this.refuseIfUnmergeable(deletionBlock, caretBlock)) return

      if (this.trackChanges && crossesBlocks) {
        if (!this.mayTrackStructurally('merge-blocks-backward')) return
        // Backspace looks BACK, so the deletion target is the earlier block.
        this.mergeBlocksTracked(deletionBlock as Element, caretBlock as Element)
        return
      }

      // Untracked. The refusal above already settled the structural question,
      // so this runs straight through — and the two cases are EXCLUSIVE: a
      // gesture that crosses a block boundary deletes the break, not a
      // character.
      if (crossesBlocks) {
        // Backspace looks BACK, so the deletion target is the earlier block.
        this.mergeBlocksRaw(deletionBlock as Element, caretBlock as Element)
      } else if (node.nodeType === 3 && (node.textContent || '').length > 1) {
        this.deleteEdgeCharacter(node as Text, 'end')
      } else {
        this.removeNode(topSingleParentAncestor(node))
      }
      this.normalize()
      this.updateUndo()
    }
  }

  /** Forward delete */
  private forwardDelete(): void {
    if (!this.deleteSelection()) {
      const ip = this.insertionPoint()
      if (!ip) return

      // AN EMPTY BLOCK MERGES INTO THE PREVIOUS ONE, whichever key you press.
      //
      // An empty block is residue — most often what a block-series delete just
      // left behind — so forward-deleting from it should REMOVE it and leave
      // the caret at the end of the previous block, exactly as Backspace does.
      // The generic forward path did the opposite: the empty block survived and
      // the NEXT block's content was pulled into it, so `<p>First</p><p></p>
      // <p>Third</p>` + Delete left `Third`'s text inside the empty block and
      // the caret at its start. Moving the caret forward makes no sense for a
      // gesture whose whole effect is that the block it was in stops existing.
      //
      // The one exception is having no previous block: there is nothing to
      // merge into, so the normal forward behaviour stands.
      const emptyBlock = this.block(ip)
      const intoPrevious =
        emptyBlock && blockIsEmpty(emptyBlock)
          ? this.siblingBlock(emptyBlock, 'back')
          : null
      if (emptyBlock && intoPrevious) {
        if (this.refuseIfUnmergeable(intoPrevious, emptyBlock)) return
        if (this.trackChanges) {
          if (!this.mayTrackStructurally('merge-blocks-forward')) return
          this.mergeBlocksTracked(intoPrevious, emptyBlock)
        } else {
          // `mergeBlocksRaw` carries the bounds markers along, since they are
          // children of the block being removed — which is what lands the caret
          // at the end of the previous block rather than nowhere.
          this.mergeBlocksRaw(intoPrevious, emptyBlock)
          this.normalize()
          this.updateUndo()
        }
        return
      }

      const node = this.deletionTarget(ip, this.parts.doc, 'forward')
      if (!node) return

      const caretBlock = this.block(ip)
      const deletionBlock = this.block(node)

      if (this.refuseIfUnmergeable(caretBlock, deletionBlock)) return

      const crossesBlocks = !!(
        deletionBlock &&
        caretBlock &&
        deletionBlock !== caretBlock
      )

      if (this.trackChanges && crossesBlocks) {
        // Delete looks FORWARD, so the caret's block is the earlier one.
        if (!this.mayTrackStructurally('merge-blocks-forward')) return
        this.mergeBlocksTracked(caretBlock as Element, deletionBlock as Element)
        return
      }

      // Untracked. Exclusive cases, as in `backspace()` — see `mergeBlocksRaw`.
      if (crossesBlocks) {
        // Delete looks FORWARD, so the caret's block is the earlier one.
        this.mergeBlocksRaw(caretBlock as Element, deletionBlock as Element)
      } else if (node.nodeType === 3 && (node.textContent || '').length > 1) {
        this.deleteEdgeCharacter(node as Text, 'start')
      } else {
        this.removeNode(topSingleParentAncestor(node))
      }
      this.normalize()
      this.updateUndo()
    }
  }

  /** Delete the current selection, return true if something was deleted */
  deleteSelection(): boolean {
    const blocks = this.selectedBlocks()

    // ASK FIRST, BEFORE ANYTHING IS MUTATED.
    //
    // A multi-block selection delete merges what is left of the first and last
    // blocks, which is structural. Deciding that after the tracked deletions
    // had already run left an overridden gesture HALF-APPLIED: the text was
    // wrapped in <tosi-del> and sitting in `changes` while the paragraph break
    // had been removed raw, so `rejectChanges()` put the words back into a
    // document whose structure had silently changed. That is the third time
    // this exact shape has appeared — on the keystroke paths, on the table
    // commands, and here — so the ordering is the fix, not another special
    // case: resolve the refusal, then run the whole gesture in one mode.
    // A cross-block selection delete is now RECORDED rather than refused: the
    // text deletion is marked inline as before, and the merge of what is left
    // of the first and last blocks is recorded structurally — both blocks out,
    // one block in, sharing the gesture's id. The marks nest (an inline
    // <tosi-del> inside the block-scoped one), which is safe precisely because
    // the group is atomic: accepting removes the blocks and their contents
    // together, rejecting unwraps outer then inner and restores everything.
    const crossesBlocks = blocks.length > 1

    // ASK FIRST, BEFORE ANYTHING IS MUTATED — the ends are the blocks whose
    // remnants get merged, so they are the ones whose pending changes matter.
    //
    // ABOVE the tracking check, so the refusal is announced in BOTH modes. The
    // guard is about valid DOM and fires with tracking off on the keystroke
    // paths, which is what README promises and `refuseMerge`'s own comment
    // says — but here it sat BELOW the `!trackChanges` early return and was
    // simply unreachable in the default mode. Same DOM, same gesture: tracking
    // on dispatched `merge-blocks-not-mergeable`, tracking off dispatched
    // nothing, on the commonest gesture in this class
    // (`reviews/0.6.0-dx-review.md`, M-2). Nothing was destroyed — the
    // observability was.
    const ends = crossesBlocks ? [blocks[0], blocks[blocks.length - 1]] : null
    const unmergeable = !!ends && !this.canMergeBlocks(ends)
    if (unmergeable) this.refuseMerge()

    if (!this.trackChanges || !crossesBlocks) {
      // Untracked: `'raw'` still re-checks mergeability before merging, so an
      // unmergeable pair deletes its text and leaves the blocks alone, exactly
      // as before. Only the event is new.
      return this.runDeleteSelection(blocks, 'raw')
    }

    if (unmergeable) {
      // The refusal is final, and the text deletion still happens TRACKED with
      // no merge — the words are representable, the paragraph break is not.
      // Overriding used to drop to a raw untracked delete, which lost tracking
      // of everything that could be tracked and STILL did not merge, because
      // `runDeleteSelection` re-rejects the pair: the override destroyed more
      // and achieved nothing it was invoked for.
      return this.runDeleteSelection(blocks, 'none')
    }
    if (!this.mayTrackStructurally('merge-blocks-selection')) {
      // The text is still deleted and still MARKED — only the merge is
      // refused, as in 0.5.x. The words are representable; the paragraph break
      // is what has no mark until 0.7.0.
      return this.runDeleteSelection(blocks, 'none')
    }
    return this.runDeleteSelection(blocks, 'tracked')
  }

  /**
   * The body of `deleteSelection`, after the structural question is settled.
   *
   * `mayMerge` is decided by the caller so that this never has to ask midway
   * through its own mutations.
   */
  private runDeleteSelection(
    blocks: Element[],
    merge: 'raw' | 'tracked' | 'none'
  ): boolean {
    let wasAnythingDeleted = false
    // One selection delete is ONE change, however many nodes and blocks it
    // spans. A reviewer accepts or rejects the deletion, not its fragments.
    const gesture = this.trackChanges ? changeId() : undefined

    // Remove completely selected blocks (not first or last).
    // This ran BEFORE any trackChanges check, so an interior paragraph in a
    // three-paragraph selection vanished with no mark and no entry in
    // `changes` — and on an exact block boundary deleteSelection() then
    // returned false, so the keydown handler fell through to backspace() and
    // ate an extra character on top.
    for (const block of blocks) {
      if (
        !block.classList.contains('first-block') &&
        !block.classList.contains('last-block')
      ) {
        this.removeNode(block, gesture)
        // Unconditionally. The `if (this.trackChanges)` here left the DEFAULT
        // path still returning false after removing an interior block, so the
        // keydown handler fell through to backspace() and ate an extra
        // character on top of the deletion — which is the defect the comment
        // above describes. Pre-existing, not a remediation regression, and it
        // needs an exact-block-boundary selection across 3+ blocks.
        wasAnythingDeleted = true
      }
    }

    // The caret can sit INSIDE the selection: after a word or block gesture
    // resetBounds() derives the bounds from `.selected`, which lands the caret
    // within the last selected character. Deleting the selected chains would
    // take the caret with them, and an editor with no insertion point silently
    // swallows everything you type.
    const keptCaret = this.insertionPoint()
    const nodes = this.selectedLeafNodes().filter((node) => node !== keptCaret)
    if (nodes.length) {
      const firstTop = topSingleParentAncestor(nodes[0])
      if (keptCaret && firstTop.parentNode) {
        firstTop.parentNode.insertBefore(keptCaret, firstTop)
      }
      // Wrap rather than remove when tracking: the reader needs to see what
      // was proposed for deletion, and by whom, until someone resolves it.
      for (const node of nodes) {
        this.removeNode(topSingleParentAncestor(node), gesture)
      }
      wasAnythingDeleted = true
    }

    // Collapse to caret — remove sel-start, keep only the caret
    const selStart = this.parts.doc.querySelector('.sel-start')
    if (selStart && !selStart.classList.contains('caret')) {
      selStart.remove()
    }
    // Clean up selection markers
    this.selectable.unmark()

    // Remove blocks that are now empty (no text content) after leaf node deletion
    // but keep the block containing the caret
    // A block left empty by the leaf deletion above. Under tracking a block is
    // never empty — its content is sitting inside a <tosi-del> — so this only
    // fires for untracked edits. Guarded anyway: this sweep could otherwise
    // remove a block holding a <tosi-del> that was created moments earlier.
    const caret = this.parts.doc.querySelector('.caret')
    for (const block of blocks) {
      if (
        this.parts.doc.contains(block) &&
        (!caret || !block.contains(caret)) &&
        blockIsEmpty(block)
      ) {
        this.removeNode(block, gesture)
      }
    }

    if (blocks.length > 1) {
      // Merge first and last blocks (if both still exist and aren't tables)
      const firstBlock = blocks[0]
      const lastBlock = blocks[blocks.length - 1]
      // Selecting across paragraphs and pressing Backspace is the COMMONEST
      // gesture in this class, and keydown routes both Backspace and Delete
      // through deleteSelection() first — so a silent refusal here shadowed
      // the merge-blocks-backward/-forward ones for every selection delete,
      // and made README's enumerated reasons untrue for the case a user hits
      // most. `mayMerge` is settled by the caller, before any mutation.
      // ONE predicate, used by every path. There were three spellings of this
      // question and they had already diverged: two checked only
      // `.editor-table`, so a plain <ul> went through and merged to loose text
      // as a direct child of the list. Untracked mode gets the same guard —
      // a raw merge of a list into a paragraph is just as wrong when nobody
      // is tracking it.
      const mergeable =
        this.parts.doc.contains(firstBlock) &&
        this.parts.doc.contains(lastBlock) &&
        this.canMergeBlocks([firstBlock, lastBlock])

      if (mergeable && merge === 'tracked') {
        // Both remnants out, one merged block in. `resolvedClone` inside the
        // primitive drops the <tosi-del>s the loop above just created, so the
        // proposed block reads as the deletion WOULD read once accepted.
        this.trackStructuralEdit([firstBlock, lastBlock], gesture)
      } else if (mergeable && merge === 'raw') {
        // THE FIRST BLOCK SURVIVES, which is the owner's rule for every block
        // gesture: deleting across blocks leaves you with a block of the type
        // at the START of the selection.
        //
        // This was the fourth implementation of block merge and the only one
        // that kept the LAST block — `mergeBlocksRaw`, `trackStructuralEdit`
        // (via `blockLike(blocksOut[0])`) and both list-item loops all keep the
        // earlier one. Before 0.6.0 the disagreement was unreachable, because
        // the tracked path REFUSED cross-block merges; once both paths merged,
        // `trackChanges` silently decided which element type and which `id`
        // survived. Measured on
        // `<h1 id="t">Heading</h1><p class="a">Paragraph</p>` with a drag from
        // mid-heading to mid-paragraph: untracked gave `<p class="a">Headgraph`
        // and tracked-then-accepted gave `<h1 id="t">Headgraph`. Same text,
        // different wrapper, decided by a flag about review.
        //
        // Routed through `mergeBlocksRaw` rather than fixed in place, so there
        // is one untracked merge and not two — and its append-in-order loop is
        // why the reverse-order bug this branch used to carry (`A <b>B</b>
        // C<i>D</i>` + `tail` merging to `<i>D</i> C<b>B</b>A tail`) cannot
        // come back: there is no anchor to insert before.
        this.mergeBlocksRaw(firstBlock, lastBlock)
      }
      this.selectable.markBounds()
      this.focus()
    } else if (wasAnythingDeleted) {
      this.updateUndo()
      this.selectable.selectionChanged()
    }

    return wasAnythingDeleted
  }

  /** Split the current block at the caret position (Enter key) */
  private splitAtCaret(): boolean {
    const ip = this.insertionPoint()
    if (!ip) return false

    const currentBlock = this.block(ip)
    if (!currentBlock) return false

    // Create a new block of the same type
    const newBlock = document.createElement(currentBlock.tagName)

    // Move everything after the caret into the new block
    let node: Node | null = ip.nextSibling
    while (node) {
      const next: Node | null = node.nextSibling
      newBlock.appendChild(node)
      node = next
    }

    // Also move the caret markers into the new block
    const selStart = currentBlock.querySelector('.sel-start')
    const selEnd = currentBlock.querySelector('.sel-end')
    if (selEnd) {
      newBlock.insertBefore(selEnd, newBlock.firstChild)
    }
    if (selStart) {
      newBlock.insertBefore(selStart, newBlock.firstChild)
    }

    // If new block is empty, add an empty text node
    if (!newBlock.textContent?.trim()) {
      const br = document.createTextNode('\u00A0') // nbsp as placeholder
      if (selStart) {
        selStart.before(br)
      } else {
        newBlock.appendChild(br)
      }
    }

    // If old block is empty, add an empty text node
    if (!currentBlock.textContent?.trim()) {
      currentBlock.appendChild(document.createTextNode('\u00A0'))
    }

    currentBlock.after(newBlock)
    this.selectable.markBounds()
    this.updateUndo('new')
    return true
  }

  /** Move caret left */
  private arrowLeft(evt: KeyboardEvent): void {
    const start = this.selectable.find('.sel-start')
    if (!start) return

    if (evt.altKey) {
      // Word movement: skip backwards to the start of the previous word
      this.moveWordLeft(evt.shiftKey)
    } else {
      const previous = previousLeafNode(start, this.parts.doc, deletableFilter)
      if (previous) {
        this.moveBoundsBefore(previous, evt.shiftKey)
      }
    }
  }

  /** Move caret right */
  private arrowRight(evt: KeyboardEvent): void {
    const end = this.selectable.find('.sel-end')
    if (!end) return

    if (evt.altKey) {
      // Word movement: skip forwards to the end of the next word
      this.moveWordRight(evt.shiftKey)
    } else {
      const next = nextLeafNode(end, this.parts.doc, deletableFilter)
      if (next) {
        this.moveBoundsAfter(next, evt.shiftKey)
      }
    }
  }

  /** Move caret left by one word */
  private moveWordLeft(extendSelection: boolean): void {
    const marker = this.selectable.find('.sel-start')
    if (!marker) return

    const block = this.block(marker)
    if (!block) return

    // Spanify to get character-level granularity
    spanify(block, true)

    let node: Node | null = previousLeafNode(marker, block, deletableFilter)
    if (!node) {
      spanify(block, false)
      return
    }

    // Skip whitespace characters
    while (node && node.nodeType === 3 && /^\s$/.test(node.textContent || '')) {
      node = previousLeafNode(node, block, deletableFilter)
    }
    // Skip word characters (non-whitespace)
    let last = node
    while (node && node.nodeType === 3 && /^\S$/.test(node.textContent || '')) {
      last = node
      const prev = previousLeafNode(node, block, deletableFilter)
      if (prev && prev.nodeType === 3 && /^\S$/.test(prev.textContent || '')) {
        node = prev
      } else {
        break
      }
    }
    if (last) {
      const start = this.selectable.find('.sel-start')
      const end = this.selectable.find('.sel-end')
      if (start && end) {
        last.parentNode?.insertBefore(start, last)
        if (!extendSelection) {
          start.after(end)
        }
      }
    }
    spanify(block, false)
    this.selectable.markBounds()
    this.focus()
  }

  /** Move caret right by one word */
  private moveWordRight(extendSelection: boolean): void {
    const marker = this.selectable.find('.sel-end')
    if (!marker) return

    const block = this.block(marker)
    if (!block) return

    // Spanify to get character-level granularity
    spanify(block, true)

    let node: Node | null = nextLeafNode(marker, block, deletableFilter)
    if (!node) {
      spanify(block, false)
      return
    }

    // Skip whitespace characters
    while (node && node.nodeType === 3 && /^\s$/.test(node.textContent || '')) {
      node = nextLeafNode(node, block, deletableFilter)
    }
    // Skip word characters (non-whitespace)
    let last = node
    while (node && node.nodeType === 3 && /^\S$/.test(node.textContent || '')) {
      last = node
      const next = nextLeafNode(node, block, deletableFilter)
      if (next && next.nodeType === 3 && /^\S$/.test(next.textContent || '')) {
        node = next
      } else {
        break
      }
    }
    if (last) {
      const start = this.selectable.find('.sel-start')
      const end = this.selectable.find('.sel-end')
      if (start && end) {
        last.parentNode?.insertBefore(end, last.nextSibling)
        if (!extendSelection) {
          end.parentNode?.insertBefore(start, end)
        }
      }
    }
    spanify(block, false)
    this.selectable.markBounds()
    this.focus()
  }

  /** Move bounds to before a target node */
  private moveBoundsBefore(target: Node, extendSelection: boolean): void {
    const start = this.selectable.find('.sel-start')
    const end = this.selectable.find('.sel-end')
    if (!start || !end) return

    if (target.nodeType === 3 && (target.textContent || '').length > 1) {
      // splitText returns the second half — insert before it (the last char)
      const lastChar = (target as Text).splitText(
        (target.textContent || '').length - 1
      )
      lastChar.parentNode?.insertBefore(start, lastChar)
    } else {
      target.parentNode?.insertBefore(start, target)
    }
    if (!extendSelection) {
      start.after(end)
    }
    this.selectable.markBounds()
    this.focus()
  }

  /** Move bounds to after a target node */
  private moveBoundsAfter(target: Node, extendSelection: boolean): void {
    const start = this.selectable.find('.sel-start')
    const end = this.selectable.find('.sel-end')
    if (!start || !end) return

    if (target.nodeType === 3 && (target.textContent || '').length > 1) {
      ;(target as Text).splitText(1)
    }
    target.parentNode?.insertBefore(end, target.nextSibling)
    if (!extendSelection) {
      end.parentNode?.insertBefore(start, end)
    }
    this.selectable.markBounds()
    this.focus()
  }

  /** Manage undo/redo stack */
  /**
   * The document's CONTENT, with every trace of the selection removed.
   *
   * Undo snapshots are full HTML and the selection lives in the DOM — bound
   * markers are elements, `.selected` is a class and sometimes a wrapper span.
   * So moving the caret changes the snapshot string even though nothing was
   * edited, and every caret move pushed an undo step that undid nothing.
   * Comparing signatures instead means only real edits create steps, while the
   * snapshots themselves keep their markers so undo still restores a selection.
   */
  private signatureOf(html: string): string {
    const scratch = document.createElement('div')
    scratch.innerHTML = html
    for (const marker of Array.from(
      scratch.querySelectorAll('.sel-start, .sel-end')
    )) {
      marker.remove()
    }
    for (const el of Array.from(
      scratch.querySelectorAll('[class], [draggable], [data-drag]')
    )) {
      el.classList.remove(
        'selected',
        'selected-block',
        'first-block',
        'last-block'
      )
      if (el.classList.length === 0) el.removeAttribute('class')
      el.removeAttribute('draggable')
      el.removeAttribute('data-drag')
    }
    // A span that carried nothing but the selection is not content
    for (const span of Array.from(scratch.querySelectorAll('span'))) {
      if (span.attributes.length === 0) {
        span.replaceWith(...Array.from(span.childNodes))
      }
    }
    scratch.normalize()
    return scratch.innerHTML
  }

  updateUndo(command?: string, reason?: string): void {
    if (this.undo.length === 0) {
      command = 'init'
    }
    if (reason && this.reasonForLastUndo === reason) {
      command = undefined
    }
    this.reasonForLastUndo = reason

    this.syncSpellingValidity()
    const html = this.docHTML

    switch (command) {
      case 'init':
        this.undo = [html]
        this.undoDepth = 0
        break
      case 'new':
        if (this.undoDepth) {
          this.undo = this.undo.slice(this.undoDepth)
          this.undoDepth = 0
        }
        // Selection-only change: refresh the current snapshot so it carries the
        // live selection, but do not create an undo step that undoes nothing.
        if (
          this.undo.length &&
          this.signatureOf(this.undo[0]) === this.signatureOf(html)
        ) {
          this.undo[0] = html
          break
        }
        this.undo.unshift(html)
        break
      case 'undo':
        if (this.undoDepth < this.undo.length - 1) {
          this.undoDepth++
          this.docHTML = this.undo[this.undoDepth]
          this.focus()
        }
        break
      case 'redo':
        if (this.undoDepth > 0) {
          this.undoDepth--
          this.docHTML = this.undo[this.undoDepth]
          this.focus()
        }
        break
      default:
        if (this.undoDepth || this.undo.length === 1) {
          // Same signature check as 'new': with a single snapshot in hand this
          // branch used to unshift unconditionally, so the FIRST selection
          // change after loading always created an empty undo step.
          if (
            this.undo.length &&
            this.signatureOf(this.undo[0]) === this.signatureOf(html)
          ) {
            this.undo[0] = html
            break
          }
          this.undo = this.undo.slice(this.undoDepth)
          this.undoDepth = 0
          this.undo.unshift(html)
        } else {
          this.undo[0] = html
        }
    }

    // The caret is painted from the markers' positions, so every edit moves it
    this.selectable?.onBoundsChanged?.()

    // Update undo/redo button states
    this.updateUndoButtons()

    // Update form value
    if (this.internals) {
      this.internals.setFormValue(html)
    }
  }

  private updateUndoButtons(): void {
    const toolbar = this.parts.toolbar
    const undoBtn = toolbar.querySelector(
      '[value="updateUndo undo"]'
    ) as HTMLButtonElement | null
    const redoBtn = toolbar.querySelector(
      '[value="updateUndo redo"]'
    ) as HTMLButtonElement | null
    if (undoBtn) undoBtn.disabled = this.undoDepth >= this.undo.length - 1
    if (redoBtn) redoBtn.disabled = this.undoDepth === 0
  }

  /**
   * A link inside the document is text you are editing, not navigation — a
   * click there is placing the caret. Ctrl/Cmd-click still follows it, which is
   * the convention every other editor uses.
   */
  private handleDocClick = (evt: MouseEvent): void => {
    if (!this.active) return
    const link = (evt.target as Element)?.closest?.('a')
    if (!link || !this.parts.doc.contains(link)) return
    if (evt.metaKey || evt.ctrlKey) {
      // Scheme allowlist: `javascript:` executes in the embedding page's origin
      // and `noopener` does not prevent it. `_self`/`_top`/`_parent` are
      // resolved BEFORE noopener is consulted, so a document-supplied target
      // would run it same-origin — always open a new context instead.
      const href = link.getAttribute('href') || ''
      if (isSafeNavigationUrl(href)) {
        window.open(href, '_blank', 'noopener')
      }
    }
    evt.preventDefault()
  }

  /** Handle shortcuts (ctrl/cmd+key) */
  private handleShortcut(evt: KeyboardEvent): void {
    // Find matching toolbar button
    const key = evt.key.toLowerCase()
    const shortcutStr = `${evt.ctrlKey || evt.metaKey ? 'ctrl+' : ''}${key}`

    // evt.key can be a quote or a backslash, which would close or escape the
    // attribute selector and throw SyntaxError out of the keydown listener.
    const escaped =
      typeof CSS !== 'undefined' && CSS.escape
        ? CSS.escape(shortcutStr)
        : shortcutStr.replace(/["\\]/g, '\\$&')
    const btn = this.parts.toolbar.querySelector(
      `[data-shortcut="${escaped}"]`
    ) as HTMLElement | null
    if (btn) {
      const value = btn.getAttribute('value')
      if (value) {
        this.doCommand(value)
        evt.preventDefault()
        evt.stopPropagation()
      }
    }
  }

  private handleKeydown = (evt: KeyboardEvent): void => {
    if (!this.active) return
    const target = evt.target as Element
    if (target.closest('.not-editable')) return

    const cell = this.caretCell()
    const ip = this.insertionPoint()
    const li = ip ? this.listItemOf(ip) : null

    switch (evt.key) {
      case 'Tab':
        evt.preventDefault()
        if (cell) {
          if (evt.shiftKey) {
            // Move to previous cell
            const prev = prevCell(cell)
            if (prev) this.moveCaretToCell(prev)
          } else {
            // Move to next cell, or create a new row if at the end
            const next = nextCell(cell)
            if (next) {
              this.moveCaretToCell(next)
            } else {
              // At last cell — create a new row
              const table = tableOf(cell)
              if (table) {
                const colCount = getColumnCount(table)
                for (let c = 0; c < colCount; c++) {
                  table.appendChild(createCell())
                }
                const newFirst = nextCell(cell)
                if (newFirst) this.moveCaretToCell(newFirst)
                this.updateUndo('new')
              }
            }
          }
        }
        break
      case 'Backspace':
        evt.preventDefault()
        if (this.deleteSelection()) {
          this.updateUndo('new')
        } else if (cell) {
          // In a table cell: don't let backspace escape the cell
          if (ip) {
            const prev = this.deletionTarget(ip, cell, 'back')
            if (prev) {
              if (prev.nodeType === 3 && (prev.textContent || '').length > 1) {
                this.deleteEdgeCharacter(prev as Text, 'end')
              } else {
                const top = topSingleParentAncestor(prev)
                if (cell.contains(top)) this.removeNode(top)
              }
              this.normalize()
              this.updateUndo()
            }
          }
        } else if (li) {
          this.listBackspace(li)
        } else {
          this.backspace()
        }
        break
      case 'Delete':
        evt.preventDefault()
        if (this.deleteSelection()) {
          this.updateUndo('new')
        } else if (cell) {
          // In a table cell: don't let delete escape the cell
          if (ip) {
            const next = this.deletionTarget(ip, cell, 'forward')
            if (next) {
              if (next.nodeType === 3 && (next.textContent || '').length > 1) {
                this.deleteEdgeCharacter(next as Text, 'start')
              } else {
                const top = topSingleParentAncestor(next)
                if (cell.contains(top)) this.removeNode(top)
              }
              this.normalize()
              this.updateUndo()
            }
          }
        } else if (li) {
          this.listForwardDelete(li)
        } else {
          this.forwardDelete()
        }
        break
      case 'Enter':
        evt.preventDefault()
        if (cell) {
          if (evt.shiftKey) {
            // Shift+Enter: move to cell below, or create a new row
            this.tableMoveDown(cell)
          } else {
            // Enter: insert <br> within the cell
            if (ip) {
              ip.before(document.createElement('br'))
              this.normalize()
              this.updateUndo()
            }
          }
        } else if (li) {
          this.deleteSelection()
          this.splitListItem(li)
        } else {
          this.deleteSelection()
          this.splitAtCaret()
        }
        break
      case 'ArrowLeft':
        evt.preventDefault()
        this.arrowLeft(evt)
        break
      case 'ArrowRight':
        evt.preventDefault()
        this.arrowRight(evt)
        break
      case 'ArrowUp':
        evt.preventDefault()
        if (cell) {
          if (evt.shiftKey) {
            // Shift+ArrowUp: move up or create new row above
            this.tableMoveUp(cell)
          } else {
            const above = cellAbove(cell)
            if (above) {
              this.moveCaretToCell(above)
            } else {
              // At first row — exit table upward
              this.exitTable(cell, 'before')
            }
          }
        } else {
          this.moveVertical('up', evt.shiftKey)
        }
        break
      case 'ArrowDown':
        evt.preventDefault()
        if (cell) {
          if (evt.shiftKey) {
            // Shift+ArrowDown: move down or create new row
            this.tableMoveDown(cell)
          } else {
            const below = cellBelow(cell)
            if (below) {
              this.moveCaretToCell(below)
            } else {
              // At last row — exit table downward
              this.exitTable(cell, 'after')
            }
          }
        } else {
          this.moveVertical('down', evt.shiftKey)
        }
        break
    }
    this.lastKey = evt.keyCode
  }

  private handleKeypress = (evt: KeyboardEvent): void => {
    if (!this.active) return
    const target = evt.target as Element
    if (target.closest('.not-editable')) return

    if (evt.ctrlKey || evt.metaKey) {
      this.handleShortcut(evt)
    } else {
      this.deleteSelection()
      if (evt.key.length === 1) {
        this.contentKey(evt.key)
      }
    }
    evt.preventDefault()
    evt.stopPropagation()
  }

  private handleCopy = (evt: ClipboardEvent): void => {
    const selected = Array.from(this.parts.doc.querySelectorAll('.selected'))
    if (selected.length === 0) return

    let html = ''
    let text = ''
    for (const el of selected) {
      html += (el as HTMLElement).outerHTML
      text += el.textContent
    }

    evt.clipboardData?.setData('text/html', html)
    evt.clipboardData?.setData('text/plain', text)
    evt.preventDefault()
  }

  private handleCut = (evt: ClipboardEvent): void => {
    this.handleCopy(evt)
    this.deleteSelection()
  }

  /**
   * Insert transferred content at the caret, honouring `pastemode`.
   *
   * Shared by paste and drop deliberately: dropping and pasting the same
   * content must produce the same document, and that only stays true if there
   * is one implementation.
   */
  private insertTransfer(html?: string | null, text?: string | null): boolean {
    const ip = this.insertionPoint()
    if (!ip) return false

    // Pasted and dropped content is an insertion like any other. Unlike typing
    // it is a SINGLE change rather than a run — you did not build it a keystroke
    // at a time, and a reviewer wants to accept or reject the paste, not its
    // individual words. So it gets its own mark regardless of what the caret
    // was already inside.
    const target = this.trackChanges ? this.openInsertion() : null
    const before = (node: Node): void => {
      if (target) target.appendChild(node)
      else ip.before(node)
    }

    if (this.pastemode === 'remove' || !html) {
      if (!text) {
        target?.remove()
        return false
      }
      before(document.createTextNode(text))
    } else {
      const temp = document.createElement('div')
      temp.innerHTML = html
      // Sanitize while the nodes are still detached. This is the single shared
      // choke point for paste AND drop, which is why it is the right place:
      // anything that reaches the document from outside passes through here.
      this.sanitize(temp)
      this.restampPastedChanges(temp)
      while (temp.firstChild) {
        before(temp.firstChild)
      }
    }
    if (target && !target.firstChild) target.remove()
    return true
  }

  /**
   * Re-stamp any change marks arriving from outside.
   *
   * The sanitizer's job is to stop script running, and `<tosi-ins>` is a
   * perfectly safe element — so pasted markup can carry `data-author`,
   * `data-time` and `data-change` verbatim, and `editor.changes` would report
   * whatever it said as fact. Two consequences, one cosmetic and one not: the
   * attribution is forged, and a pasted `data-change` can COLLIDE with a live
   * id, so accepting one change silently accepts the other.
   *
   * Attribution is client-asserted document content either way (see
   * SECURITY.md) — there is no identity here to authenticate against. What we
   * can guarantee is that a mark in this document says who put it there, which
   * is the person pasting, now.
   */
  private restampPastedChanges(root: Element): void {
    const marks = root.querySelectorAll(`${INS_TAG}, ${DEL_TAG}`)
    if (!marks.length) return
    const id = changeId()
    for (const mark of Array.from(marks)) {
      // RE-stamping, not stamping: the inbound mark may carry someone else's
      // name, and `stampMark` only sets a name when there is one to set.
      if (!this.changeAuthor.name) mark.removeAttribute('data-author-name')
      this.stamp(mark, id)
      // Block scope is a property of a deletion THIS editor performed, not
      // something inbound markup gets to assert. kilpi is an attribute
      // blocklist, so `data-*` survives paste, drop and `value` verbatim — and
      // a tracked whole-block delete copied out of another editor carries this
      // attribute, so no hand-crafted HTML is needed to reach it. Left in
      // place, a later `acceptChanges()` would delete the pasting document's
      // paragraph.
      mark.removeAttribute(BLOCK_DELETE_ATTR)
      mark.removeAttribute(BLOCK_INSERT_ATTR)
    }
  }

  private handlePaste = (evt: ClipboardEvent): void => {
    if (!this.active) return

    const html = evt.clipboardData?.getData('text/html')
    const text = evt.clipboardData?.getData('text/plain')

    this.deleteSelection()
    this.insertTransfer(html, text)

    this.normalize()
    this.updateUndo('new')
    evt.preventDefault()
  }

  /** True while a drag that STARTED in this editor is in flight */
  private draggingSelection = false

  /**
   * Offer the selection as a draggable object in both representations, so the
   * receiver picks: styled markup for a rich target, clean text for a plain one.
   */
  private handleDragStart = (evt: DragEvent): void => {
    if (!this.active || !evt.dataTransfer) return
    const selected = this.selectable.findAll('.selected')
    if (selected.length === 0) return

    const container = document.createElement('div')
    for (const el of selected) container.appendChild(el.cloneNode(true))
    evt.dataTransfer.setData('text/html', container.innerHTML)
    evt.dataTransfer.setData('text/plain', container.textContent || '')
    evt.dataTransfer.effectAllowed = 'copyMove'
    this.draggingSelection = true
  }

  /**
   * The drop indicator IS the caret — we own it, so there is no separate
   * insertion bar to keep in sync with where the text will actually land.
   */
  private handleDragOver = (evt: DragEvent): void => {
    if (!this.active) return
    evt.preventDefault()
    if (evt.dataTransfer) {
      evt.dataTransfer.dropEffect = evt.altKey ? 'copy' : 'move'
    }
    const target = evt.target as Element
    if (target instanceof Element) {
      this.selectable.placeCaretAt(evt.clientX, evt.clientY)
    }
  }

  private handleDrop = (evt: DragEvent): void => {
    if (!this.active || !evt.dataTransfer) return
    evt.preventDefault()

    const internal = this.draggingSelection
    this.draggingSelection = false

    // Dropping a selection onto itself is a no-op, not a self-destruct
    const caret = this.insertionPoint()
    if (internal && caret?.closest('.selected')) {
      this.clearDraggable()
      return
    }

    const files = Array.from(evt.dataTransfer.files || [])
    const images = files.filter((file) => file.type.startsWith('image/'))
    if (images.length) {
      void this.insertDroppedImages(images)
      this.clearDraggable()
      return
    }

    const html = evt.dataTransfer.getData('text/html')
    const text = evt.dataTransfer.getData('text/plain')

    // Move WITHIN the editor; Alt copies. A drop outside this editor never
    // reaches here, so leaving the editor is always a copy — the source
    // document is never edited by something we cannot see the result of.
    if (internal && !evt.altKey) {
      this.deleteSelection()
    } else {
      this.selectable.unmark()
    }
    this.clearDraggable()
    this.insertTransfer(html, text)
    this.normalize()
    this.updateUndo('new')
    this.focus()
  }

  private handleDragEnd = (): void => {
    // Never delete here: a drop outside this editor is a copy by design
    this.draggingSelection = false
    this.clearDraggable()
  }

  private clearDraggable(): void {
    for (const el of Array.from(
      this.parts.doc.querySelectorAll('[draggable]')
    )) {
      el.removeAttribute('draggable')
      el.removeAttribute('data-drag')
    }
  }

  /** Read dropped image files in as data URIs */
  private async insertDroppedImages(images: File[]): Promise<void> {
    for (const file of images) {
      const url: string = await new Promise((resolve) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || ''))
        reader.readAsDataURL(file)
      })
      if (url) this.doCommandWith('insertImage', url, file.name)
    }
  }

  /** Find the cell edge near a pointer position, returns [table, colIndex] or null */
  private cellEdgeAt(evt: PointerEvent): [HTMLElement, number] | null {
    const target = evt.target as Element
    const cell = target.closest('.editor-table > li') as HTMLElement | null
    if (!cell) return null
    const table = cell.parentElement
    if (!table || !table.classList.contains('editor-table')) return null

    const rect = cell.getBoundingClientRect()
    const colCount = getColumnCount(table)
    const col = colOfCell(cell, colCount)
    const edgeThreshold = 4

    // Check right edge (resize column to the right)
    if (
      Math.abs(evt.clientX - rect.right) < edgeThreshold &&
      col < colCount - 1
    ) {
      return [table, col]
    }
    // Check left edge (resize column to the left)
    if (Math.abs(evt.clientX - rect.left) < edgeThreshold && col > 0) {
      return [table, col - 1]
    }
    return null
  }

  // ---- Touch affordance methods ----

  /** Update position of touch affordance handles based on selection bounds */
  private updateTouchAffordances(): void {
    if (!this.touchAffordances) return

    // Clearing the padding moves every line back, so the caret has to be
    // repainted on the way OUT as well as on the way in. The ResizeObserver
    // should also catch this, but the caret is cheap (0.015ms) and correctness
    // here should not depend on which box the host's layout happens to change.
    if (!this.isTouchInteraction && !this.lozengeExpanded) {
      this.touchAffordances.style.display = 'none'
      this.touchLozenge!.style.display = 'none'
      this.parts.doc.style.paddingTop = ''
      this.parts.doc.style.paddingBottom = ''
      this.syncCaret()
      return
    }

    const selStart = this.parts.doc.querySelector('.sel-start')
    const selEnd = this.parts.doc.querySelector('.sel-end')
    if (!selStart || !selEnd) {
      this.touchAffordances.style.display = 'none'
      this.touchLozenge!.style.display = 'none'
      this.parts.doc.style.paddingTop = ''
      this.parts.doc.style.paddingBottom = ''
      this.syncCaret()
      return
    }

    const docRect = this.parts.doc.getBoundingClientRect()
    const startRect = this.markerRect(selStart)
    const endRect = this.markerRect(selEnd)

    // Make room for the DOTS, if they would otherwise fall outside the
    // document box. It is the dot that has to be visible, not the 44px hit box
    // around it — that box is invisible and overlapping the edge costs nothing
    // — so the clearance is one dot plus a little, derived from the constant
    // rather than written out. It used to be a hand-written 48/52 pair sized
    // for the old square handle: the same quantity in two places, in the file
    // that already says that is where it drifts.
    //
    // The lozenge gets no padding of its own on purpose. It floats over the
    // text, as iOS's does, and `lozengePlacement` already keeps it inside the
    // visible band; reserving space for it would push every line around
    // whenever a selection changed.
    if (this.touchDrags.size === 0) {
      const clearance = AFFORDANCE_DOT + 4
      const pad = `${clearance}px`
      // Subtract existing padding to check where selection would be without it
      const existingTopPad = parseFloat(this.parts.doc.style.paddingTop) || 0
      const existingBottomPad =
        parseFloat(this.parts.doc.style.paddingBottom) || 0
      const selTop =
        Math.min(startRect.top, endRect.top) - clearance - existingTopPad
      const selBottom =
        Math.max(startRect.bottom, endRect.bottom) +
        clearance +
        existingBottomPad
      const wantTop = selTop < docRect.top ? pad : ''
      const wantBottom = selBottom > docRect.bottom ? pad : ''
      const hadTop = this.parts.doc.style.paddingTop
      const hadBottom = this.parts.doc.style.paddingBottom
      if (wantTop !== hadTop || wantBottom !== hadBottom) {
        this.parts.doc.style.paddingTop = wantTop
        this.parts.doc.style.paddingBottom = wantBottom
      }
    }

    // Show them straight away, wherever the text is NOW. If the padding just
    // changed, the ResizeObserver repositions them as the transition animates,
    // so they follow the text instead of being hidden for a guessed 160ms and
    // reappearing. That guess also had a failure mode this does not: if the
    // transition never ran, the affordances stayed invisible.
    this.touchAffordances.style.display = 'block'
    this.touchAffordances.style.opacity = '1'
    this.touchLozenge!.style.display = 'flex'
    // AFTER display, not before: `positionLozenge` measures `offsetWidth`, and
    // a `display: none` element measures zero — which centred it at half the
    // page width and then moved it on the next reposition. Show, then place.
    this.positionAffordances()
  }

  private positionAffordances(): void {
    const selStart = this.parts.doc.querySelector('.sel-start')
    const selEnd = this.parts.doc.querySelector('.sel-end')
    if (!selStart || !selEnd) return

    const docRect = this.parts.doc.getBoundingClientRect()
    const startRect = this.markerRect(selStart)
    const endRect = this.markerRect(selEnd)

    const startX = startRect.left - docRect.left + this.parts.doc.scrollLeft
    const startY = startRect.top - docRect.top + this.parts.doc.scrollTop
    const endX = endRect.right - docRect.left + this.parts.doc.scrollLeft
    const endY = endRect.bottom - docRect.top + this.parts.doc.scrollTop

    // The DOTS bracket the selection: the start dot sits directly above its
    // first character and the end dot directly below its last, each centred on
    // the character's own x. The hit box then centres on the dot, which the
    // flex rules in the stylesheet do for free — so these two writes place the
    // painted circle and the 44px target together, and splitting
    // AFFORDANCE_SIZE in two is what makes that expressible.
    const half = AFFORDANCE_HIT / 2
    const dot = AFFORDANCE_DOT / 2
    this.touchHandleStart!.style.left = `${startX - half}px`
    this.touchHandleStart!.style.top = `${startY - dot - half}px`
    this.touchHandleEnd!.style.left = `${endX - half}px`
    this.touchHandleEnd!.style.top = `${endY + dot - half}px`

    this.positionLozenge(startRect, endRect)
  }

  /**
   * Place the lozenge above or below the selection, centred on the page.
   *
   * In HOST coordinates, not document ones, because the lozenge is a sibling of
   * `[part="doc"]` rather than a child of it. That also removes the scroll
   * arithmetic the handles need: the visible band is simply the doc element's
   * box, so scrolling moves the band and `lozengePlacement` re-answers, instead
   * of a doc-coordinate placement needing `scrollTop` added back to stay on
   * screen. `handleGeometryChange` already repositions on scroll and resize.
   *
   * The dots' own clearance is added to the selection's box before asking, so
   * "clear of the selection" means clear of the handles too — a lozenge tucked
   * neatly against the text but underneath the start dot is not clear of
   * anything a finger can see.
   */
  private positionLozenge(
    startRect: { top: number; bottom: number },
    endRect: { top: number; bottom: number }
  ): void {
    const lozenge = this.touchLozenge
    if (!lozenge) return

    const hostRect = this.getBoundingClientRect()
    const docRect = this.parts.doc.getBoundingClientRect()
    const clearance = AFFORDANCE_DOT

    const { x, y } = lozengePlacement(
      {
        top: Math.min(startRect.top, endRect.top) - hostRect.top - clearance,
        bottom:
          Math.max(startRect.bottom, endRect.bottom) - hostRect.top + clearance,
      },
      // Measured, not assumed: the condensed and expanded states are different
      // sizes, and the labels are set in the host page's font.
      { width: lozenge.offsetWidth, height: lozenge.offsetHeight },
      {
        left: docRect.left - hostRect.left,
        top: docRect.top - hostRect.top,
        right: docRect.right - hostRect.left,
        bottom: docRect.bottom - hostRect.top,
      }
    )
    lozenge.style.left = `${x}px`
    lozenge.style.top = `${y}px`
  }

  private handleAffordanceDragStart = (evt: PointerEvent): void => {
    const handle = evt.currentTarget as HTMLElement
    const which = handle === this.touchHandleStart ? 'start' : 'end'
    handle.setPointerCapture(evt.pointerId)

    // Where the BOUND is, relative to the finger — so the drag moves the
    // character under the bound, not the character under the fingertip, which
    // the dot is deliberately not sitting on.
    //
    // Taken from the marker's own geometry rather than reconstructed from the
    // handle's box plus half a line height. That reconstruction was correct
    // only while the handle was a square whose anchor CORNER touched the
    // character; with a dot centred above the line it would be wrong by half a
    // hit box, and `markerRect` is the function whose whole job is this
    // measurement. (A marker generates no box of its own — see `markerRect` —
    // so measuring the marker directly is exactly the mistake this avoids.)
    const markerSelector = which === 'start' ? '.sel-start' : '.sel-end'
    const marker = this.parts.doc.querySelector(markerSelector)
    const boundRect = marker ? this.markerRect(marker) : null

    const offsetX = boundRect ? boundRect.left - evt.clientX : 0
    const offsetY = boundRect
      ? (boundRect.top + boundRect.bottom) / 2 - evt.clientY
      : 0

    this.touchDrags.set(evt.pointerId, {
      target: which,
      offsetX,
      offsetY,
    })

    // The OTHER bound becomes the anchor, which is what makes a handle drag the
    // same gesture as a finger drag across text — and therefore sticky. Without
    // this the handles were a third copy of "move a bound to the character
    // under the pointer", and on a phone the handles are how a selection is
    // adjusted, so nothing a user did there ever snapped.
    this.selectable.beginBoundDrag(which)

    // A moving selection makes the actions it describes stale, and the finger
    // is about to be where the lozenge is. The CSS fades it out for the
    // duration; collapsing it also drops the outside-tap listener.
    this.collapseLozenge()

    // Disable transitions during drag
    this.touchAffordances!.classList.add('dragging')
    this.touchLozenge!.classList.add('-dragging')

    evt.preventDefault()
    evt.stopPropagation()
  }

  private handleAffordanceDragMove = (evt: PointerEvent): void => {
    const drag = this.touchDrags.get(evt.pointerId)
    if (!drag) return

    // Apply offset so the cursor position is below/above the finger
    const cursorX = evt.clientX + drag.offsetX
    const cursorY = evt.clientY + drag.offsetY

    // Temporarily hide affordances to find element at the offset position
    const affordanceEl = evt.currentTarget as HTMLElement
    affordanceEl.style.pointerEvents = 'none'
    this.touchAffordances!.style.pointerEvents = 'none'
    const elementAtPoint = this.shadowRoot!.elementFromPoint(cursorX, cursorY)
    affordanceEl.style.pointerEvents = 'auto'
    this.touchAffordances!.style.pointerEvents = ''

    if (
      !elementAtPoint ||
      elementAtPoint.closest('.not-selectable') ||
      elementAtPoint.classList.contains('not-selectable')
    ) {
      return
    }

    // Measured, not spanified. Dragging a selection handle used to wrap the
    // whole target block in per-character spans on every pointer move.
    //
    // Delegated rather than done here: this used to be its own copy of "move a
    // bound to the character under the pointer", so it stayed character-precise
    // while the mouse and touch paths inside Selectable became sticky. One copy
    // now, and the handle inherits whatever `stickySelection` says.
    // `extendTo` already ends in `markRange` via `extendSelection`, so the
    // `markBounds()` that used to follow it re-marked the identical range —
    // the same O(document) sweep twice per pointer move. Nor is it needed on
    // the bail-out path: `extendTo` only returns early when there is no hit or
    // no marker, and neither changes the DOM.
    this.selectable.extendTo(cursorX, cursorY, drag.target)

    // Just move the dragged handle to follow the pointer: the HIT BOX centres
    // on the finger, so the dot does too, and the bound stays at the offset
    // position the drag started with.
    const docRect = this.parts.doc.getBoundingClientRect()
    const handle = evt.currentTarget as HTMLElement
    const handleX = evt.clientX - docRect.left + this.parts.doc.scrollLeft
    const handleY = evt.clientY - docRect.top + this.parts.doc.scrollTop
    handle.style.left = `${handleX - AFFORDANCE_HIT / 2}px`
    handle.style.top = `${handleY - AFFORDANCE_HIT / 2}px`

    evt.preventDefault()
    evt.stopPropagation()
  }

  private handleAffordanceDragEnd = (evt: PointerEvent): void => {
    if (!this.touchDrags.has(evt.pointerId)) return

    const handle = evt.currentTarget as HTMLElement
    // Already released on `pointercancel`, and gone by definition on
    // `lostpointercapture` — where releasing again throws NotFoundError and
    // would take the rest of this teardown with it.
    if (handle.hasPointerCapture?.(evt.pointerId)) {
      handle.releasePointerCapture(evt.pointerId)
    }
    this.touchDrags.delete(evt.pointerId)

    // Only despanify when all drags are done
    if (this.touchDrags.size === 0) {
      // Clear the anchor, as mouseup and touchend do. A stale one would make
      // the next gesture sticky to the word this drag anchored on.
      this.selectable.endBoundDrag()
      this.selectable.despanify()
      this.selectable.selectionChanged()
      // Remove dragging class after reposition so handles settle with transition
      requestAnimationFrame(() => {
        this.touchAffordances!.classList.remove('dragging')
        this.touchLozenge!.classList.remove('-dragging')
      })
    }

    evt.preventDefault()
    evt.stopPropagation()
  }

  /**
   * Build the action lozenge: the common actions inline, the rest behind a
   * chevron that turns the same element into a vertical menu.
   *
   * ONE action list, with `extra` marking what the chevron reveals. The
   * previous design had a condensed button and a separately-built menu, which
   * is two lists that can disagree; here `display: none` is the only
   * difference between the two states, so they cannot.
   */
  /**
   * Is anything SELECTED, as opposed to anything selectable being under the
   * caret? Measured from the bounds markers, because `.selected` is not the
   * answer: it marks leaf-level elements, so a selection spanning two empty
   * paragraphs carries none at all while being a real, non-collapsed
   * selection. (`syncCaret` uses that same `.selected` test to decide the
   * caret is collapsed, and is wrong in the same case — see board #3187.)
   */
  private hasSelection(): boolean {
    const start = this.parts.doc.querySelector('.sel-start')
    const end = this.parts.doc.querySelector('.sel-end')
    if (!start || !end) return false
    const range = document.createRange()
    range.setStartAfter(start)
    range.setEndBefore(end)
    return !range.collapsed
  }

  private buildLozenge(): HTMLElement {
    const lozenge = document.createElement('div')
    lozenge.className = 'touch-lozenge not-selectable do-not-spanify'

    const selectedText = (): string =>
      this.selectable
        .findAll('.selected')
        .map((el) => el.textContent)
        .join('')

    const actions: Array<{
      label: string
      extra?: boolean
      /**
       * What this action needs before it will run. ONE declaration per
       * action, enforced at the single place the buttons are wired — `Cut`
       * used to carry its own `if (!text) return` and the `Copy` beside it
       * did not, so one tap on a bare caret called `clipboard.writeText('')`
       * and wiped the system clipboard. State destroyed outside the editor,
       * with no undo and no receipt.
       *
       * A bare caret does reach the lozenge: `updateTouchAffordances` gates
       * on a touch interaction plus the existence of the two bounds markers,
       * and `createBounds()` makes both on every tap.
       *
       * TWO VALUES, BECAUSE THEY ARE TWO QUESTIONS, and conflating them cost
       * a regression inside the fix for the paragraph above. `'text'` is what
       * the clipboard needs — writing `''` is the harm. `'selection'` is what
       * an edit needs, and a selection can legitimately contain no text: a
       * selection spanning two EMPTY paragraphs has nothing to copy and a
       * perfectly good block merge to perform. Gating Delete on text made
       * that gesture a silent no-op.
       */
      requires?: 'text' | 'selection'
      action: () => void
    }> = [
      {
        label: 'Cut',
        requires: 'text',
        action: () => {
          navigator.clipboard.writeText(selectedText())
          this.deleteSelection()
          this.updateUndo('new')
        },
      },
      {
        label: 'Copy',
        requires: 'text',
        action: () => {
          navigator.clipboard.writeText(selectedText())
        },
      },
      {
        label: 'Paste',
        action: () => {
          navigator.clipboard.readText().then((text) => {
            if (!text) return
            // THROUGH `insertTransfer`, which is documented as the single
            // shared choke point for everything that reaches the document
            // from outside — it is the only caller of `openInsertion`,
            // `sanitize` and `restampPastedChanges`, and the only reader of
            // `pastemode`. Inserting a bare text node here instead recorded
            // the deletion half of a tracked paste and not the insertion
            // half, so rejecting restored the original text and left the
            // pasted text beside it: a document no gesture produces.
            // The same TRACKING choreography as `handlePaste`, deliberately
            // — and not the same arguments: `handlePaste` passes the HTML
            // flavour and this passes null, so `insertTransfer` takes its
            // plain-text branch whatever `pastemode` says. That is the
            // remaining touch/keyboard divergence, board #3175; do not read
            // this comment as saying the two paths agree.
            this.deleteSelection()
            this.insertTransfer(null, text)
            this.normalize()
            this.updateUndo('new')
          })
        },
      },
      {
        label: 'Delete',
        extra: true,
        requires: 'selection',
        action: () => {
          this.deleteSelection()
          this.updateUndo('new')
        },
      },
      {
        label: 'Bold',
        extra: true,
        action: () => this.doCommand('setText font-weight bold'),
      },
      {
        label: 'Italic',
        extra: true,
        action: () => this.doCommand('setText font-style italic'),
      },
      {
        label: 'Plain',
        extra: true,
        action: () =>
          this.doCommand(
            'setText font-weight normal; setText font-style normal; setText text-decoration none'
          ),
      },
    ]

    for (const { label, extra, requires, action } of actions) {
      const btn = document.createElement('button')
      btn.className = `touch-lozenge-item not-selectable${
        extra ? ' -extra' : ''
      }`
      btn.textContent = label
      btn.addEventListener('pointerdown', (e) => {
        e.stopPropagation()
        e.preventDefault()
        if (requires === 'text' && !selectedText()) {
          this.collapseLozenge()
          return
        }
        if (requires === 'selection' && !this.hasSelection()) {
          this.collapseLozenge()
          return
        }
        action()
        this.collapseLozenge()
      })
      lozenge.appendChild(btn)
    }

    const chevron = document.createElement('button')
    chevron.className = 'touch-lozenge-chevron not-selectable'
    chevron.setAttribute('aria-label', 'More actions')
    chevron.appendChild(icons.chevronRight())
    chevron.addEventListener('pointerdown', (e) => {
      e.stopPropagation()
      e.preventDefault()
      this.toggleLozenge()
    })
    lozenge.appendChild(chevron)

    return lozenge
  }

  private toggleLozenge(): void {
    if (this.lozengeExpanded) {
      this.collapseLozenge()
      return
    }
    this.lozengeExpanded = true
    this.touchLozenge!.classList.add('-expanded')
    // Taller now, so where it fits has changed — the same placement rule, run
    // again, rather than a second rule for the expanded case.
    this.positionAffordances()

    // Dismiss on a tap outside. Registered on expand and removed on collapse,
    // so there is exactly one listener and it exists only while there is
    // something to dismiss. The chevron's own pointerdown stops propagating
    // before this can see it.
    this.lozengeDismiss = (e: Event) => {
      if (this.touchLozenge && !this.touchLozenge.contains(e.target as Node)) {
        this.collapseLozenge()
      }
    }
    this.parts.doc.addEventListener('pointerdown', this.lozengeDismiss)
  }

  private lozengeDismiss: ((e: Event) => void) | null = null

  private collapseLozenge(): void {
    if (this.lozengeDismiss) {
      this.parts.doc.removeEventListener('pointerdown', this.lozengeDismiss)
      this.lozengeDismiss = null
    }
    if (!this.lozengeExpanded) return
    this.lozengeExpanded = false
    this.touchLozenge?.classList.remove('-expanded')
    this.positionAffordances()
  }

  private handleResizePointerDown = (evt: PointerEvent): void => {
    const edge = this.cellEdgeAt(evt)
    if (!edge) return

    const [table, col] = edge
    this.resizeTable = table
    this.resizeCol = col
    this.resizeStartX = evt.clientX

    // Get current pixel widths from the table's actual rendered columns
    const firstRowCells = getCellsInRow(table, 0, getColumnCount(table))
    this.resizeStartWidths = firstRowCells.map(
      (c) => c.getBoundingClientRect().width
    )

    evt.preventDefault()
    evt.stopPropagation()
    this.parts.doc.setPointerCapture(evt.pointerId)
  }

  private handleResizePointerMove = (evt: PointerEvent): void => {
    // Update cursor when hovering near cell edges
    if (!this.resizeTable) {
      const edge = this.cellEdgeAt(evt)
      this.parts.doc.style.cursor = edge ? 'col-resize' : ''
      return
    }

    // Active resize drag
    const dx = evt.clientX - this.resizeStartX
    const newWidths = [...this.resizeStartWidths]
    newWidths[this.resizeCol] = Math.max(30, newWidths[this.resizeCol] + dx)
    newWidths[this.resizeCol + 1] = Math.max(
      30,
      newWidths[this.resizeCol + 1] - dx
    )

    setColumnWidths(
      this.resizeTable,
      newWidths.map((w) => `${w}px`)
    )
  }

  private handleResizePointerUp = (evt: PointerEvent): void => {
    if (this.resizeTable) {
      this.updateUndo('new')
      this.resizeTable = null
      this.resizeCol = -1
      this.parts.doc.style.cursor = ''
      this.parts.doc.releasePointerCapture(evt.pointerId)
    }
  }

  private isToolbarEvent(target: Element): boolean {
    // Check if the event target is inside a slotted toolbar/menubar element
    return (
      target.closest('[slot="toolbar"]') !== null ||
      target.closest('[slot="menubar"]') !== null
    )
  }

  private handleToolbarClick = (evt: Event): void => {
    const target = evt.target as Element
    if (!this.isToolbarEvent(target)) return

    const btn = target.closest('button')
    if (!btn) return

    const value = btn.getAttribute('value')
    if (value) {
      this.doCommand(value)
    }
  }

  private handleToolbarChange = (evt: Event): void => {
    const target = evt.target as Element
    if (!this.isToolbarEvent(target)) return

    const select = target.closest('select') || target.closest('tosi-select')
    if (!select) return

    const value = (select as HTMLSelectElement).value
    if (!value) return

    // A select in the bars is not necessarily a command source. The locale
    // picker is a <select> whose value is a locale code, so every locale change
    // ran `doCommand('en')` and logged "unrecognized command en" — and a locale
    // code that happened to match a command name would have RUN it. Only act
    // when the value actually names a command; anything else belongs to a
    // widget that is not ours.
    const name = value.trim().split(/[\s;]/)[0]
    if (!name || !(name in this.commands)) return

    this.doCommand(value)
  }
}

// Register the footnote element alongside the editor: a document LOADED with
// existing footnote markup must upgrade its markers, not only documents where
// someone runs insertFootnote.
defineFootnote()

export const tosijsStyledEditor =
  TosijsStyledEditor.elementCreator() as ElementCreator<TosijsStyledEditor>
