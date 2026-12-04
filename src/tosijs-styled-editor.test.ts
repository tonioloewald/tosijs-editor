import { test, expect, describe, beforeEach, afterEach } from 'bun:test'
import { renumberFootnotes } from './commands'
import {
  TosijsStyledEditor,
  tosijsStyledEditor,
  lozengePlacement,
  LOZENGE_GAP,
} from './tosijs-styled-editor'
import { changeId, diffWords, MAX_DIFF_TOKENS } from './changes'

describe('TosijsStyledEditor', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  test('class exists', () => {
    expect(TosijsStyledEditor).toBeDefined()
  })

  test('elementCreator exists', () => {
    expect(tosijsStyledEditor).toBeDefined()
    expect(typeof tosijsStyledEditor).toBe('function')
  })

  test('has static formAssociated', () => {
    expect(TosijsStyledEditor.formAssociated).toBe(true)
  })

  test('has initAttributes', () => {
    expect(TosijsStyledEditor.initAttributes).toBeDefined()
    expect(TosijsStyledEditor.initAttributes.widgets).toBe('none')
    expect(TosijsStyledEditor.initAttributes.name).toBe('')
    expect(TosijsStyledEditor.initAttributes.required).toBe(false)
  })

  test('creates element', () => {
    const el = tosijsStyledEditor()
    expect(el).toBeInstanceOf(HTMLElement)
    expect(el.tagName.toLowerCase()).toBe('tosijs-styled-editor')
  })

  test('creates element with initial content', () => {
    const el = tosijsStyledEditor({}, '<p>Hello</p>') as TosijsStyledEditor
    container.appendChild(el)
    // Content gets moved to doc on connectedCallback
    expect(el.parts.doc).not.toBeNull()
    expect(el.parts.doc.innerHTML).toContain('Hello')
  })

  test('has commands object', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    expect(el.commands).toBeDefined()
    expect(typeof el.commands.setText).toBe('function')
    expect(typeof el.commands.setBlockType).toBe('function')
    expect(typeof el.commands.setBlocks).toBe('function')
    expect(typeof el.commands.setDebug).toBe('function')
  })

  test('doCommand dispatches to custom commands added to editor.commands', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    const calls: string[][] = []
    el.commands.custom = (_ctx, ...args) => {
      calls.push(args)
    }
    el.doCommand('custom alpha beta')
    expect(calls).toEqual([['alpha', 'beta']])
  })

  test('deleteSelection keeps a caret to type into', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    const doc = el.parts.doc
    // The shape a word gesture leaves behind: the caret sits INSIDE the last
    // selected character, because resetBounds() derives bounds from .selected.
    doc.innerHTML =
      '<p class="selected-block first-block last-block">' +
      '<span class="spanified selected">E</span>' +
      '<span class="spanified selected">d</span>' +
      '<span class="spanified selected">i<input class="sel-end caret"></span>' +
      '<span class="spanified">t</span></p>'

    expect(doc.querySelector('input.caret')).not.toBeNull()
    el.deleteSelection()

    // Without a caret there is no insertion point, so typing silently does nothing
    expect(doc.querySelector('input.caret')).not.toBeNull()
    expect(doc.textContent).not.toContain('Edi')
  })

  describe('typing across a direction boundary', () => {
    function editorWith(html: string) {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = html
      return el
    }
    // contentKey is private; typing goes through the keypress handler
    function type(el: TosijsStyledEditor, key: string) {
      const caret = el.parts.doc.querySelector('input.caret')!
      caret.dispatchEvent(
        new KeyboardEvent('keypress', { bubbles: true, cancelable: true, key })
      )
    }

    test('an LTR run typed into an RTL block gets its own isolate', () => {
      const el = editorWith('<p dir="rtl">x<input class="sel-end caret"></p>')
      type(el, 'a')
      const isolate = el.parts.doc.querySelector('span[dir="ltr"]')
      expect(isolate).not.toBeNull()
      // Both the text AND the caret must be inside it, or the caret still
      // resolves against the block and lands on the wrong side.
      expect(isolate!.textContent).toContain('a')
      expect(isolate!.querySelector('input.caret')).not.toBeNull()
    })

    test('consecutive characters extend one isolate, not one each', () => {
      const el = editorWith('<p dir="rtl">x<input class="sel-end caret"></p>')
      for (const key of ['a', 'b', 'c']) type(el, key)
      expect(el.parts.doc.querySelectorAll('span[dir="ltr"]').length).toBe(1)
      expect(
        el.parts.doc.querySelector('span[dir="ltr"]')!.textContent
      ).toContain('abc')
    })

    test('text agreeing with its block is left alone', () => {
      const el = editorWith('<p>x<input class="sel-end caret"></p>')
      type(el, 'a')
      expect(el.parts.doc.querySelector('span[dir]')).toBeNull()
    })

    test('RTL typed into an RTL block needs no isolate', () => {
      const el = editorWith('<p dir="rtl">x<input class="sel-end caret"></p>')
      type(el, '\u0627')
      expect(el.parts.doc.querySelector('span[dir]')).toBeNull()
    })

    test('neutral characters take the run they land in', () => {
      const el = editorWith('<p dir="rtl">x<input class="sel-end caret"></p>')
      type(el, '1')
      type(el, ' ')
      expect(el.parts.doc.querySelector('span[dir]')).toBeNull()
    })
  })

  describe('drag and drop editing', () => {
    function editorWith(html: string) {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = html
      return el
    }
    function transfer(data: Record<string, string> = {}) {
      const store: Record<string, string> = { ...data }
      return {
        files: [] as File[],
        effectAllowed: '',
        dropEffect: '',
        setData(type: string, value: string) {
          store[type] = value
        },
        getData: (type: string) => store[type] || '',
      }
    }
    function fire(el: TosijsStyledEditor, type: string, init: any = {}) {
      const evt: any = new Event(type, { bubbles: true, cancelable: true })
      Object.assign(evt, init)
      ;(init.target || el.parts.doc).dispatchEvent(evt)
      return evt
    }

    test('the selection becomes a draggable object offering both types', () => {
      // plain text: markNode wraps it, which is what happens in real use.
      // (A bare <span class="selected"> would be UNWRAPPED by unmark(), since
      // removing the class leaves it with no attributes at all.)
      const el = editorWith('<p>hi</p>')
      const p = el.parts.doc.querySelector('p')!
      el.selectable.markRange(p, p)
      const dragged = el.parts.doc.querySelector('[draggable]')
      expect(dragged).not.toBeNull()
      expect(dragged!.getAttribute('data-drag')).toContain('text/html')
      expect(dragged!.getAttribute('data-drag')).toContain('text/plain')
    })

    test('dragstart offers styled AND plain representations', () => {
      const el = editorWith('<p><span class="selected"><b>bold</b></span></p>')
      const dt = transfer()
      fire(el, 'dragstart', { dataTransfer: dt })
      expect(dt.getData('text/html')).toContain('<b>')
      expect(dt.getData('text/plain')).toBe('bold')
      expect(dt.effectAllowed).toBe('copyMove')
    })

    test('an internal drop MOVES: the source is gone', () => {
      const el = editorWith(
        '<p><span class="selected">move me</span></p><p>here<input class="sel-end caret"></p>'
      )
      fire(el, 'dragstart', { dataTransfer: transfer() })
      fire(el, 'drop', {
        dataTransfer: transfer({ 'text/plain': 'move me' }),
        altKey: false,
      })
      // one copy only — the original was removed
      expect(el.parts.doc.textContent!.split('move me').length - 1).toBe(1)
    })

    test('alt makes an internal drop COPY: both remain', () => {
      const el = editorWith(
        '<p><span class="selected">copy me</span></p><p>here<input class="sel-end caret"></p>'
      )
      fire(el, 'dragstart', { dataTransfer: transfer() })
      fire(el, 'drop', {
        dataTransfer: transfer({ 'text/plain': 'copy me' }),
        altKey: true,
      })
      expect(el.parts.doc.textContent!.split('copy me').length - 1).toBe(2)
    })

    test('dragend never deletes — leaving the editor is a copy', () => {
      const el = editorWith('<p><span class="selected">keep me</span></p>')
      fire(el, 'dragstart', { dataTransfer: transfer() })
      // no drop here: the drag landed in another window
      fire(el, 'dragend', {})
      expect(el.parts.doc.textContent).toContain('keep me')
      expect(el.parts.doc.querySelector('[draggable]')).toBeNull()
    })

    test('dropping a selection onto itself does nothing', () => {
      const el = editorWith(
        '<p><span class="selected">self<input class="sel-end caret"></span></p>'
      )
      fire(el, 'dragstart', { dataTransfer: transfer() })
      fire(el, 'drop', { dataTransfer: transfer({ 'text/plain': 'self' }) })
      expect(el.parts.doc.textContent).toContain('self')
    })

    test('the doc declares what it accepts', () => {
      const el = editorWith('<p>x</p>')
      const accepts = el.parts.doc.getAttribute('data-drop') || ''
      for (const type of ['text/html', 'text/plain', 'Files']) {
        expect(accepts).toContain(type)
      }
    })
  })

  describe('the caret is painted, not inserted', () => {
    function editor() {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      return el
    }

    test('markers in the text are inert spans, never replaced elements', () => {
      const el = editor()
      el.parts.doc.innerHTML = '<p>hello</p>'
      const bounds = el.selectable.createBounds()
      const markers = [...bounds.childNodes] as Element[]
      // an <input> here is a REPLACED element: it breaks the shaping run and
      // tears cursive scripts apart around the caret
      for (const m of markers) expect(m.tagName).toBe('SPAN')
      expect(markers.some((m) => m.classList.contains('sel-start'))).toBe(true)
      expect(markers.some((m) => m.classList.contains('caret'))).toBe(true)
    })

    test('resetBounds also creates spans', () => {
      const el = editor()
      el.parts.doc.innerHTML = '<p><span class="selected">hi</span></p>'
      el.selectable.resetBounds()
      const markers = el.parts.doc.querySelectorAll('.sel-start, .sel-end')
      expect(markers.length).toBeGreaterThan(0)
      for (const m of markers) expect(m.tagName).toBe('SPAN')
    })

    test('the overlay is a sibling of the doc, not a child of it', () => {
      const el = editor()
      // a child of [part=doc] is styled as a document BLOCK and shows up in
      // selectedBlocks(), block() and arrow navigation
      expect(el.parts.caret.parentElement).not.toBe(el.parts.doc)
      expect(el.parts.doc.contains(el.parts.caret)).toBe(false)
      expect(el.parts.doc.contains(el.parts.edgeStart)).toBe(false)
    })

    test('the overlay never leaks into value', () => {
      const el = editor()
      el.parts.doc.innerHTML = '<p>content</p>'
      expect(el.value).toContain('content')
      expect(el.value).not.toContain('part="caret"')
      expect(el.value).not.toContain('selection-edge')
    })

    test('bounds changes notify the component so the caret can be repainted', () => {
      const el = editor()
      el.parts.doc.innerHTML = '<p>hello</p>'
      let repaints = 0
      const previous = el.selectable.onBoundsChanged
      el.selectable.onBoundsChanged = () => {
        repaints += 1
        previous?.()
      }
      el.selectable.removeBounds()
      // painted from the markers' positions, so it must repaint when they move
      expect(repaints).toBeGreaterThan(0)
    })
  })

  test('has selectable after connection', () => {
    const el = tosijsStyledEditor({}, '<p>Test</p>') as TosijsStyledEditor
    container.appendChild(el)
    expect(el.selectable).toBeDefined()
  })

  test('doCommand method exists', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    expect(typeof el.doCommand).toBe('function')
  })

  test('active defaults to true', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    expect(el.active).toBe(true)
  })

  test('pastemode defaults to merge', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    expect(el.pastemode).toBe('merge')
  })

  describe('touch affordances', () => {
    test('creates touch affordance elements in doc', () => {
      const el = tosijsStyledEditor({}, '<p>Test</p>') as TosijsStyledEditor
      container.appendChild(el)
      const affordances = el.parts.doc.querySelector('.touch-affordances')
      expect(affordances).not.toBeNull()
    })

    test('the affordance container holds the two handles', () => {
      const el = tosijsStyledEditor({}, '<p>Test</p>') as TosijsStyledEditor
      container.appendChild(el)
      const affordances = el.parts.doc.querySelector('.touch-affordances')!
      expect(affordances.children.length).toBe(2)
    })

    test('touch affordances have correct classes', () => {
      const el = tosijsStyledEditor({}, '<p>Test</p>') as TosijsStyledEditor
      container.appendChild(el)
      const doc = el.parts.doc
      expect(doc.querySelector('.touch-handle-start')).not.toBeNull()
      expect(doc.querySelector('.touch-handle-end')).not.toBeNull()
    })

    /**
     * The lozenge is a sibling of [part="doc"], not a child, for the reason
     * written at `content`: a child of the doc element is a document BLOCK and
     * turns up in `selectedBlocks()`, `block()` and arrow navigation. The
     * handles have to be in there because they are anchored to scrolling text;
     * the lozenge is centred on the page, so it does not.
     *
     * The concrete symptom when it WAS a child: its seven labels joined the
     * document's own text, and four unrelated deletion tests started reading
     * "onetwoCutCopyPasteDeleteBoldItalicPlain".
     */
    test('the lozenge is beside the document, not inside it', () => {
      const el = tosijsStyledEditor({}, '<p>Test</p>') as TosijsStyledEditor
      container.appendChild(el)
      expect(el.parts.doc.querySelector('.touch-lozenge')).toBeNull()
      const lozenge = el.shadowRoot!.querySelector('.touch-lozenge')
      expect(lozenge).not.toBeNull()
      // A direct child of the shadow root, so it has no parentElement at all —
      // which is the assertion: it is not inside any element of the document.
      expect(lozenge!.parentElement).toBeNull()
      // The point of the move, stated directly.
      expect(el.parts.doc.textContent).not.toContain('Cut')
      expect(el.parts.doc.textContent).not.toContain('Paste')
    })

    test('touch affordances not visible without touch interaction', () => {
      const el = tosijsStyledEditor({}, '<p>Test</p>') as TosijsStyledEditor
      container.appendChild(el)
      // Without touch interaction, affordances should not be displayed as 'block'
      const affordances = el.parts.doc.querySelector(
        '.touch-affordances'
      ) as HTMLElement
      expect(affordances.style.display).not.toBe('block')
    })

    test('touch affordances have do-not-spanify class', () => {
      const el = tosijsStyledEditor({}, '<p>Test</p>') as TosijsStyledEditor
      container.appendChild(el)
      const affordances = el.parts.doc.querySelector('.touch-affordances')!
      expect(affordances.classList.contains('do-not-spanify')).toBe(true)
    })
  })

  describe('value property', () => {
    test('get returns doc innerHTML', () => {
      const el = tosijsStyledEditor({}, '<p>Hello</p>') as TosijsStyledEditor
      container.appendChild(el)
      expect(el.value).toContain('Hello')
    })

    test('set updates doc innerHTML', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.value = '<p>New content</p>'
      expect(el.parts.doc.innerHTML).toContain('New content')
    })
  })

  describe('block detection', () => {
    test('finds top-level block for nested node', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      // Manually set up doc content for reliable testing
      el.parts.doc.innerHTML = '<p><b>Bold text</b></p>'
      const b = el.parts.doc.querySelector('b')!
      const block = el.block(b)
      expect(block).not.toBeNull()
      expect(block!.tagName).toBe('P')
    })
  })

  describe('insertionPoint', () => {
    // This test used to build its own `<input class="sel-end caret">` and then
    // assert the selector found it. That passes whatever the editor actually
    // does — so when the markers stopped being `<input>` elements, the selector
    // `input.caret` silently matched nothing, insertionPoint() returned null
    // forever, and every command that inserts at the caret quietly did nothing.
    // The test stayed green throughout. Use the REAL bounds, not a fixture.
    test('finds the caret the selection system actually creates', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>Test</p>'
      const p = el.parts.doc.querySelector('p')!
      p.appendChild(el.selectable.createBounds())

      const ip = el.insertionPoint()
      expect(ip).not.toBeNull()
      expect(ip!.classList.contains('caret')).toBe(true)
      expect(el.parts.doc.contains(ip)).toBe(true)
    })

    test('commands that insert at the caret find one', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>Test</p>'
      const p = el.parts.doc.querySelector('p')!
      p.appendChild(el.selectable.createBounds())

      // insertTable bails out on a null insertion point, so reaching the DOM at
      // all is the assertion: this is what was silently broken.
      el.doCommand('insertTable')
      expect(el.parts.doc.querySelector('ul.editor-table')).not.toBeNull()
    })
  })

  describe('pasted and dropped content is sanitized', () => {
    // The component replaced contentEditable but not the sanitization the
    // browser was doing on its behalf. Pasted HTML reaches the live document,
    // `value`, `internals.setFormValue` and every undo snapshot — so an
    // unsanitized payload is stored, re-served, and re-fired on undo.
    const pasteInto = (el: TosijsStyledEditor, html: string): void => {
      el.parts.doc.innerHTML = '<p>Target</p>'
      const p = el.parts.doc.querySelector('p')!
      p.appendChild(el.selectable.createBounds())
      const data = {
        getData: (type: string) => (type === 'text/html' ? html : 'plain'),
        types: ['text/html', 'text/plain'],
      }
      const evt = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'clipboardData', { value: data })
      el.parts.doc.dispatchEvent(evt)
    }

    test('strips handlers and javascript: URLs from pasted HTML', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      pasteInto(
        el,
        '<img src="x" onerror="boom()"><a href="javascript:boom()">x</a><script>boom()</script>'
      )
      const html = el.value
      expect(html).not.toMatch(/onerror/i)
      expect(html).not.toMatch(/javascript:/i)
      expect(el.parts.doc.querySelectorAll('script').length).toBe(0)
    })

    test('keeps ordinary formatting and unknown plugin elements', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      pasteInto(el, '<b>bold</b> <x-plugin data-k="1">plugin</x-plugin>')
      const html = el.value
      expect(html).toMatch(/<b>bold<\/b>/)
      expect(html).toMatch(/x-plugin/)
      expect(html).toMatch(/plugin/)
    })

    test('a handler cannot survive into an undo snapshot', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      pasteInto(el, '<img src="x" onerror="boom()" data-probe="1">')
      el.doCommand('updateUndo new')
      el.doCommand('updateUndo undo')
      expect(el.value).not.toMatch(/onerror/i)
    })
  })

  describe('the sanitizer is swappable', () => {
    test('a host can replace it, and replacing it takes effect', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      const seen: string[] = []
      el.sanitize = (root: Element) => {
        seen.push(root.innerHTML)
        root.querySelectorAll('b').forEach((b) => b.remove())
      }
      el.parts.doc.innerHTML = '<p>T</p>'
      const p = el.parts.doc.querySelector('p')!
      p.appendChild(el.selectable.createBounds())
      const data = {
        getData: (t: string) =>
          t === 'text/html' ? '<b>gone</b><i>kept</i>' : 'x',
        types: ['text/html'],
      }
      const evt = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'clipboardData', { value: data })
      el.parts.doc.dispatchEvent(evt)

      expect(seen.length).toBe(1)
      expect(seen[0]).toMatch(/<b>gone<\/b>/)
      expect(el.value).not.toMatch(/<b>/)
      expect(el.value).toMatch(/<i>kept<\/i>/)
    })
  })

  describe('footnotes maintain themselves', () => {
    // The bug this element exists to fix: renumberFootnotes was correct all
    // along, but only ever ran at INSERTION time. Deleting a reference left its
    // text orphaned in the list and the survivors mis-numbered. Lifecycle is
    // the missing caller.
    const editorWithTwoFootnotes = (): TosijsStyledEditor => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>one two three</p>'
      const p = el.parts.doc.querySelector('p')!
      const text = p.firstChild as Text
      // two markers, in document order
      const mid = document.createElement('span')
      mid.className = 'sel-end caret'
      text.parentNode!.appendChild(mid)
      el.doCommand('insertFootnote First')
      el.doCommand('insertFootnote Second')
      return el
    }

    const flush = async () => {
      await Promise.resolve()
      await Promise.resolve()
    }

    test('two footnotes number 1 and 2', async () => {
      const el = editorWithTwoFootnotes()
      await flush()
      const nums = [...el.parts.doc.querySelectorAll('tosi-footnote a')].map(
        (a) => a.textContent
      )
      expect(nums).toEqual(['1', '2'])
      expect(el.parts.doc.querySelectorAll('li.footnote').length).toBe(2)
    })

    test('deleting a reference removes its entry and renumbers — no command run', async () => {
      const el = editorWithTwoFootnotes()
      await flush()
      // remove the FIRST marker the way an edit would, and run nothing else
      el.parts.doc.querySelector('tosi-footnote')!.remove()
      await flush()

      expect(el.parts.doc.querySelectorAll('tosi-footnote').length).toBe(1)
      // the orphan is gone
      expect(el.parts.doc.querySelectorAll('li.footnote').length).toBe(1)
      // and the survivor renumbered from 2 to 1
      expect(el.parts.doc.querySelector('tosi-footnote a')!.textContent).toBe(
        '1'
      )
      expect(el.parts.doc.querySelector('li.footnote')!.textContent).toContain(
        'Second'
      )
    })

    test('undo restores both without the disconnect eating an entry', async () => {
      const el = editorWithTwoFootnotes()
      await flush()
      el.doCommand('updateUndo new')
      el.parts.doc.querySelector('tosi-footnote')!.remove()
      await flush()
      el.doCommand('updateUndo new')

      el.doCommand('updateUndo undo')
      await flush()
      // innerHTML replacement disconnects every marker and reconnects its
      // replacement; a synchronous reconcile would have deleted entries whose
      // markers were about to come back.
      expect(el.parts.doc.querySelectorAll('li.footnote').length).toBe(2)
    })
  })

  describe('spell checking', () => {
    // The point is not the squiggle — browsers draw that for free. It is that
    // the application can ASK, which no contentEditable editor can.
    const editorWith = (html: string, wrong: string[]): TosijsStyledEditor => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = html
      const bad = new Set(wrong)
      el.spellChecker = (words) => new Set(words.filter((w) => bad.has(w)))
      return el
    }

    test('marks what the checker rejects, and nothing else', async () => {
      const el = editorWith('<p>the quick borwn fox</p>', ['borwn'])
      const errors = await el.checkSpelling()
      expect(errors.length).toBe(1)
      expect(errors[0].word).toBe('borwn')
      expect(el.parts.doc.querySelectorAll('tosi-misspelling').length).toBe(1)
      expect(el.parts.doc.textContent).toBe('the quick borwn fox')
    })

    test('the query the browser refuses to answer', async () => {
      const el = editorWith('<p>teh quick borwn fox</p>', ['teh', 'borwn'])
      await el.checkSpelling()
      expect(el.spellingErrors.map((e) => e.word)).toEqual(['teh', 'borwn'])
    })

    test('accepting a word drops its marks and clears the errors', async () => {
      // The form-validity half is asserted separately, with a recording
      // `internals` stub — see 'an unresolved misspelling makes the field
      // invalid'. (This comment used to claim verification by a browser fence
      // that did not exist, which is worse than no coverage: it stops the next
      // reader looking.)
      const el = editorWith('<p>borwn fox</p>', ['borwn'])
      await el.checkSpelling()
      expect(el.spellingErrors.length).toBe(1)

      el.acceptWord('borwn')
      expect(el.spellingErrors.length).toBe(0)
      expect(el.parts.doc.textContent).toBe('borwn fox')

      // and it stays accepted on the next check
      await el.checkSpelling()
      expect(el.spellingErrors.length).toBe(0)
    })

    test('marks never reach value, the form value, or undo', async () => {
      const el = editorWith('<p>borwn fox</p>', ['borwn'])
      await el.checkSpelling()
      expect(el.parts.doc.querySelectorAll('tosi-misspelling').length).toBe(1)
      // the mark is visible in the document but absent from the serialization
      expect(el.value).not.toMatch(/tosi-misspelling/)
      expect(el.value).toContain('borwn fox')
      // and reading value did not disturb what the user sees
      expect(el.parts.doc.querySelectorAll('tosi-misspelling').length).toBe(1)
    })

    // happy-dom ships no attachInternals(), so `this.internals` is undefined
    // and the ENTIRE payoff of formAssociated — an unresolved spelling error
    // blocking a real form submit — went unasserted, with a comment claiming
    // a browser check that does not exist. `internals` is a public optional
    // field on the tosijs base, so a recording stub makes it assertable here.
    interface ValidityCall {
      flags: ValidityStateFlags
      message?: string
    }
    const withInternals = (el: TosijsStyledEditor): ValidityCall[] => {
      const calls: ValidityCall[] = []
      el.internals = {
        setValidity: (flags: ValidityStateFlags, message?: string) => {
          calls.push({ flags, message })
        },
        setFormValue: () => {},
      } as unknown as ElementInternals
      return calls
    }

    test('an unresolved misspelling makes the field invalid', async () => {
      const el = editorWith('<p>borwn fox</p>', ['borwn'])
      const calls = withInternals(el)
      await el.checkSpelling()
      const last = calls[calls.length - 1]
      expect(last.flags.customError).toBe(true)
      expect(last.message).toContain('borwn')
    })

    test('accepting the word clears the invalidity', async () => {
      const el = editorWith('<p>indemnitor pays</p>', ['indemnitor'])
      const calls = withInternals(el)
      await el.checkSpelling()
      el.acceptWord('indemnitor', 'dictionary')
      expect(calls[calls.length - 1].flags.customError).toBeFalsy()
    })

    test('replacing the document does not leave a stale spelling error', async () => {
      // The message named a word that was no longer in the document and was
      // anchored to a detached node, with no way for the user to see why the
      // form would not submit. undo, redo, `value =` and form reset all go
      // through the same setter, so all four were affected.
      const el = editorWith('<p>borwn fox</p>', ['borwn'])
      const calls = withInternals(el)
      await el.checkSpelling()
      expect(calls[calls.length - 1].flags.customError).toBe(true)

      el.value = '<p>brown fox</p>'
      expect(calls[calls.length - 1].flags.customError).toBeFalsy()
      expect(el.spellingErrors.length).toBe(0)
    })

    test('a second check does not mark up a document that moved on', async () => {
      // The checker is awaited, so the document can change underneath it.
      // Nothing that crosses the await is a live node reference; the hits are
      // re-derived against the document as it is when the answer arrives.
      const el = editorWith('<p>alpha here</p>', [])
      let release: (v: Set<string>) => void = () => {}
      el.spellChecker = () =>
        new Promise<Set<string>>((resolve) => {
          release = resolve
        })
      const pending = el.checkSpelling()
      el.parts.doc.innerHTML = '<p>beta here</p>'
      release(new Set(['beta']))
      const errors = await pending

      // marked against the CURRENT document, not the one we walked before
      expect(errors.map((e) => e.word)).toEqual(['beta'])
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('beta here')
    })

    // A CARET INSIDE A WORD is the commonest thing a caret does, and the
    // markers are real elements, so they split the text node. There is no blur
    // handler anywhere: one click leaves a marker in the text indefinitely.
    const caretAfter = (el: TosijsStyledEditor, chars: number): void => {
      const p = el.parts.doc.querySelector('p')!
      const text = p.firstChild as Text
      const marker = document.createElement('span')
      marker.className = 'sel-end caret'
      const range = document.createRange()
      range.setStart(text, chars)
      range.collapse(true)
      range.insertNode(marker)
      // the precondition: the word really is split across two text nodes
      expect(p.childNodes.length).toBeGreaterThan(1)
    }

    test('a caret inside a word does not make that word misspelled', async () => {
      const el = editorWith('<p>the brown fox</p>', [])
      const asked: string[][] = []
      el.spellChecker = (words) => {
        asked.push([...words])
        // a checker that knows only real words: anything else is "wrong"
        const real = new Set(['the', 'brown', 'fox'])
        return new Set(words.filter((w) => !real.has(w)))
      }
      caretAfter(el, 6) // "the br|own fox"

      const errors = await el.checkSpelling()
      expect(asked[0].sort()).toEqual(['brown', 'fox', 'the'])
      expect(errors.map((e) => e.word)).toEqual([])
    })

    test('the caret survives the check it did not break', async () => {
      const el = editorWith('<p>the brown fox</p>', ['brown'])
      caretAfter(el, 6)
      await el.checkSpelling()
      // still exactly one caret, still inside the word, text intact
      expect(el.parts.doc.querySelectorAll('.sel-end').length).toBe(1)
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('the brown fox')
      expect(el.spellingErrors.map((e) => e.word)).toEqual(['brown'])
    })

    test('deleted text is not spell checked', async () => {
      // Flagging a typo inside a <tosi-del> makes it unfixable: the word is
      // on its way out, and the only way to clear the flag would be to accept
      // the typo into the dictionary.
      const el = editorWith('<p><tosi-del>teh</tosi-del>the fox</p>', ['teh'])
      const errors = await el.checkSpelling()
      expect(errors.map((e) => e.word)).toEqual([])
    })

    // ADJACENT marks are the routine case, not an exotic one. Range.insertNode
    // leaves an empty text node between two marks, and any normalize() — which
    // Selectable runs on nearly every edit path — collapses it, leaving the
    // marks as direct siblings. Reading `value` then has to put back a mark
    // whose saved anchor is ANOTHER mark that is itself still unwrapped.
    test('two ADJACENT marks survive a read of value', async () => {
      const el = editorWith('<p>teh borwn fox</p>', ['teh', 'borwn'])
      await el.checkSpelling()
      // delete the space between them, as one Backspace would
      const p = el.parts.doc.querySelector('p')!
      const marks0 = [...p.querySelectorAll('tosi-misspelling')]
      marks0[0].nextSibling!.remove()
      el.parts.doc.normalize()
      // the precondition this test is ABOUT: they are now direct siblings
      expect(marks0[0].nextSibling).toBe(marks0[1])
      expect(el.parts.doc.querySelectorAll('tosi-misspelling').length).toBe(2)

      const html = el.value
      expect(html).not.toMatch(/tosi-misspelling/)
      expect(html).toContain('tehborwn fox')
      // the marks are still there, still in the right order, still wrapping
      // the right words — reading a value must not edit the document
      const marks = [...el.parts.doc.querySelectorAll('tosi-misspelling')]
      expect(marks.map((m) => m.textContent)).toEqual(['teh', 'borwn'])
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('tehborwn fox')
    })

    test('a run of marks with no spaces between them survives', async () => {
      // CJK segments without spaces, so every mark abuts the next with no
      // separating text node at all.
      const el = editorWith('<p>東京都庁前駅</p>', ['東京', '都庁', '前駅'])
      await el.checkSpelling()
      // Segmenter splits this with no spaces, so Range.insertNode leaves only
      // EMPTY text nodes between the marks — and normalize() collapses those,
      // which is how marks become true siblings without anyone editing.
      el.parts.doc.normalize()
      const marks = [...el.parts.doc.querySelectorAll('tosi-misspelling')]
      expect(marks[0].nextSibling).toBe(marks[1])
      const before = marks.length
      expect(before).toBeGreaterThan(1)

      expect(() => el.value).not.toThrow()
      expect(el.parts.doc.querySelectorAll('tosi-misspelling').length).toBe(
        before
      )
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('東京都庁前駅')
    })

    test('typing in a document with adjacent marks still records undo', async () => {
      // updateUndo() reads docHTML as its first act, inside the keypress
      // listener — which swallows exceptions. A throw there loses the undo
      // snapshot and the form value silently, on an ordinary keystroke.
      const el = editorWith('<p>東京都庁前駅</p>', ['東京', '都庁'])
      await el.checkSpelling()
      el.parts.doc.normalize()

      const before = el.value
      expect(() => el.updateUndo('new')).not.toThrow()
      expect(el.value).toBe(before)
      expect(el.parts.doc.querySelectorAll('tosi-misspelling').length).toBe(2)
    })

    // Accepting is the OTHER half of the workflow, and in a jargon-heavy domain
    // it is the common half: the usual answer to an unknown word is "that is a
    // real word", not "I mistyped". The two scopes exist because they have
    // different lifetimes - a contract's defined terms belong to that document,
    // a firm's terms of art belong to the user.
    test('document scope accepts a word here only', async () => {
      const el = editorWith('<p>indemnitor pays</p>', ['indemnitor'])
      await el.checkSpelling()
      expect(el.spellingErrors.length).toBe(1)

      el.acceptWord('indemnitor', 'document')
      expect(el.spellingErrors.length).toBe(0)
      expect(el.documentWords.has('indemnitor')).toBe(true)
      expect(el.userDictionary.has('indemnitor')).toBe(false)

      await el.checkSpelling()
      expect(el.spellingErrors.length).toBe(0)
    })

    test('dictionary scope accepts it everywhere', async () => {
      const el = editorWith('<p>indemnitor pays</p>', ['indemnitor'])
      await el.checkSpelling()
      el.acceptWord('indemnitor', 'dictionary')

      expect(el.userDictionary.has('indemnitor')).toBe(true)
      expect(el.documentWords.has('indemnitor')).toBe(false)

      // a different document, same user dictionary
      const other = editorWith('<p>the indemnitor again</p>', ['indemnitor'])
      other.userDictionary = el.userDictionary
      await other.checkSpelling()
      expect(other.spellingErrors.length).toBe(0)
    })

    test('the host is told what to persist, and where', async () => {
      const el = editorWith('<p>indemnitor and lessor</p>', [
        'indemnitor',
        'lessor',
      ])
      const persisted: Array<[string, string]> = []
      el.handleWordAccepted = (word, scope) => persisted.push([word, scope])
      await el.checkSpelling()

      el.acceptWord('indemnitor', 'document')
      el.acceptWord('lessor', 'dictionary')
      expect(persisted).toEqual([
        ['indemnitor', 'document'],
        ['lessor', 'dictionary'],
      ])
    })

    test('accepting one word leaves the others unresolved', async () => {
      const el = editorWith('<p>indemnitor borwn lessor</p>', [
        'indemnitor',
        'borwn',
        'lessor',
      ])
      await el.checkSpelling()
      expect(el.spellingErrors.length).toBe(3)

      el.acceptWord('indemnitor', 'document')
      el.acceptWord('lessor', 'dictionary')
      // the actual typo is still flagged - accepting jargon must not launder it
      expect(el.spellingErrors.map((e) => e.word)).toEqual(['borwn'])
    })

    test('re-checking converges rather than accumulating', async () => {
      const el = editorWith('<p>borwn borwn</p>', ['borwn'])
      await el.checkSpelling()
      await el.checkSpelling()
      await el.checkSpelling()
      expect(el.parts.doc.querySelectorAll('tosi-misspelling').length).toBe(2)
      expect(el.parts.doc.textContent).toBe('borwn borwn')
    })

    test('the checker is asked once per DISTINCT word', async () => {
      const el = editorWith('<p>a a a b b c</p>', [])
      const asked: string[][] = []
      el.spellChecker = (words) => {
        asked.push(words)
        return new Set<string>()
      }
      await el.checkSpelling()
      expect(asked.length).toBe(1)
      expect([...asked[0]].sort()).toEqual(['a', 'b', 'c'])
    })

    test('code is not spell checked', async () => {
      const el = editorWith('<p>fix <code>borwn</code> now</p>', ['borwn'])
      const errors = await el.checkSpelling()
      expect(errors.length).toBe(0)
    })

    // THE CONTAINER CASE — the thing EXTENSIBILITY.md flagged as untested.
    test('text inside a mark is still ordinary editable content', async () => {
      const el = editorWith('<p>the borwn fox</p>', ['borwn'])
      await el.checkSpelling()
      const mark = el.parts.doc.querySelector('tosi-misspelling')!

      // the editor's own traversal sees the word — it is not opaque
      const walker = document.createTreeWalker(
        el.parts.doc,
        NodeFilter.SHOW_TEXT
      )
      const texts: string[] = []
      let n: Node | null
      while ((n = walker.nextNode())) texts.push((n as Text).data)
      expect(texts.join('')).toBe('the borwn fox')

      // editing inside it works, and clearing leaves the correction intact
      const inner = mark.firstChild as Text
      inner.data = 'brown'
      el.clearSpelling()
      expect(el.parts.doc.textContent).toBe('the brown fox')
      expect(el.parts.doc.querySelectorAll('tosi-misspelling').length).toBe(0)
    })

    test('clearing a mark leaves no stray text nodes behind', async () => {
      const el = editorWith('<p>the borwn fox</p>', ['borwn'])
      await el.checkSpelling()
      el.clearSpelling()
      const p = el.parts.doc.querySelector('p')!
      expect(p.childNodes.length).toBe(1)
      expect(p.firstChild!.nodeType).toBe(3)
    })
  })

  describe('tracked changes', () => {
    const editorWith = (html: string): TosijsStyledEditor => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = html
      return el
    }
    const llm = { id: 'model', name: 'Proofreader' }

    test('a revision that changes nothing touches nothing', async () => {
      const el = editorWith('<p>the quick brown fox</p>')
      const before = el.value
      const n = await el.reviseWith((t) => t, llm)
      expect(n).toBe(0)
      expect(el.value).toBe(before)
      expect(el.changes.length).toBe(0)
    })

    test('a word swap becomes one deletion and one insertion', async () => {
      const el = editorWith('<p>the quick brown fox</p>')
      const n = await el.reviseWith((t) => t.replace('quick', 'nimble'), llm)
      expect(n).toBe(2)

      const kinds = el.changes.map((c) => c.kind).sort()
      expect(kinds).toEqual(['delete', 'insert'])
      expect(el.changes.every((c) => c.author === 'model')).toBe(true)
      expect(el.changes.every((c) => c.authorName === 'Proofreader')).toBe(true)
      // both readings are present in the document until someone decides
      expect(el.parts.doc.textContent).toContain('quick')
      expect(el.parts.doc.textContent).toContain('nimble')
    })

    test('accepting takes the revision, rejecting keeps the original', async () => {
      const revise = (t: string) => t.replace('quick', 'nimble')

      const accepted = editorWith('<p>the quick brown fox</p>')
      await accepted.reviseWith(revise, llm)
      accepted.acceptChanges()
      expect(accepted.parts.doc.querySelector('p')!.textContent).toBe(
        'the nimble brown fox'
      )
      expect(accepted.changes.length).toBe(0)

      const rejected = editorWith('<p>the quick brown fox</p>')
      await rejected.reviseWith(revise, llm)
      rejected.rejectChanges()
      expect(rejected.parts.doc.querySelector('p')!.textContent).toBe(
        'the quick brown fox'
      )
      expect(rejected.changes.length).toBe(0)
    })

    test('changes are resolved one at a time, by id', async () => {
      const el = editorWith('<p>teh quick borwn fox</p>')
      await el.reviseWith(
        (t) => t.replace('teh', 'the').replace('borwn', 'brown'),
        llm
      )
      expect(el.changes.length).toBe(4)

      // accept the first correction only
      const firstInsert = el.changes.find(
        (c) => c.kind === 'insert' && c.text.includes('the')
      )!
      el.acceptChanges(firstInsert.id)
      const firstDelete = el.changes.find(
        (c) => c.kind === 'delete' && c.text.includes('teh')
      )!
      el.acceptChanges(firstDelete.id)

      // the other correction is still pending
      expect(el.changes.length).toBe(2)
      expect(el.parts.doc.textContent).toContain('the quick')
      expect(el.parts.doc.textContent).toContain('borwn')
    })

    test('what a model returns is TEXT, never markup', async () => {
      const el = editorWith('<p>hello world</p>')
      await el.reviseWith(() => 'hello <img src=x onerror="boom()"> world', llm)
      // no element was created from the response
      expect(el.parts.doc.querySelector('img')).toBeNull()
      expect(el.value).not.toMatch(/<img/)
      // the characters survive as literal text, visible for review
      expect(el.parts.doc.textContent).toContain('<img')
    })

    test('text already under review is not revised again', async () => {
      const el = editorWith('<p>the quick brown fox</p>')
      await el.reviseWith((t) => t.replace('quick', 'nimble'), llm)
      const after = el.changes.length
      // a second pass must not mark up the marks
      await el.reviseWith((t) => t.replace('nimble', 'swift'), llm)
      expect(el.changes.length).toBe(after)
    })

    test('tracked text inside a mark is still editable content', async () => {
      const el = editorWith('<p>the quick brown fox</p>')
      await el.reviseWith((t) => t.replace('quick', 'nimble'), llm)
      const ins = el.parts.doc.querySelector('tosi-ins')!
      // a reviewer can adjust a proposal before accepting it
      ;(ins.firstChild as Text).data = ' agile'
      el.acceptChanges()
      expect(el.parts.doc.querySelector('p')!.textContent).toBe(
        'the agile brown fox'
      )
    })

    test('changes survive serialization — a tracked document is a document', async () => {
      const el = editorWith('<p>the quick brown fox</p>')
      await el.reviseWith((t) => t.replace('quick', 'nimble'), llm)
      const html = el.value
      expect(html).toMatch(/tosi-ins/)
      expect(html).toMatch(/data-author="model"/)

      const reopened = editorWith(html)
      expect(reopened.changes.length).toBe(2)
      expect(reopened.changes[0].author).toBe('model')
    })
  })

  describe('live change tracking', () => {
    // The whole mechanism is one predicate: is the caret already inside an
    // insertion that is mine, this session? These tests are about when that
    // predicate flips, because that is the only thing that decides whether a
    // keystroke extends a change or opens a new one.
    const typing = (): TosijsStyledEditor => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>hello world</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const p = el.parts.doc.querySelector('p')!
      p.appendChild(el.selectable.createBounds())
      return el
    }
    const type = (el: TosijsStyledEditor, text: string): void => {
      for (const ch of text) {
        el.parts.doc.dispatchEvent(
          new KeyboardEvent('keypress', {
            key: ch,
            bubbles: true,
            cancelable: true,
          })
        )
      }
    }

    test('a continuous run of typing is ONE insertion', () => {
      const el = typing()
      type(el, 'abc')
      const ins = el.parts.doc.querySelectorAll('tosi-ins')
      expect(ins.length).toBe(1)
      expect(ins[0].textContent).toBe('abc')
      expect(ins[0].getAttribute('data-author')).toBe('alex')
    })

    test('typing is not tracked when tracking is off', () => {
      const el = typing()
      el.trackChanges = false
      type(el, 'abc')
      expect(el.parts.doc.querySelectorAll('tosi-ins').length).toBe(0)
      expect(el.parts.doc.querySelector('p')!.textContent).toContain('abc')
    })

    test('moving the caret out opens a NEW insertion', () => {
      const el = typing()
      type(el, 'ab')
      // move the caret out of the insertion, the way a click or arrow would
      const p = el.parts.doc.querySelector('p')!
      const caret = el.insertionPoint()!
      p.appendChild(caret)
      type(el, 'cd')
      const ins = [...el.parts.doc.querySelectorAll('tosi-ins')]
      expect(ins.length).toBe(2)
      expect(ins.map((i) => i.textContent)).toEqual(['ab', 'cd'])
    })

    test("another author's insertion is not extended", () => {
      const el = typing()
      type(el, 'ab')
      // the same caret, but now someone else is typing
      el.changeAuthor = { id: 'sam', name: 'Sam' }
      type(el, 'cd')
      const ins = [...el.parts.doc.querySelectorAll('tosi-ins')]
      expect(ins.length).toBe(2)
      expect(ins[1].getAttribute('data-author')).toBe('sam')
    })

    test('an insertion is never nested inside another insertion', () => {
      // Nesting makes `changes` report two overlapping ids, and rejecting the
      // outer silently discards the inner. The case that hurts is pasting
      // inside SOMEONE ELSE'S insertion: rejecting their change would throw
      // away your text.
      const el = typing()
      type(el, 'ab')
      const mine = el.parts.doc.querySelector('tosi-ins')!
      // a different author's mark, with our caret inside it
      mine.setAttribute('data-author', 'sam')
      type(el, 'cd')

      const all = [...el.parts.doc.querySelectorAll('tosi-ins')]
      expect(all.length).toBe(2)
      for (const ins of all) {
        expect(ins.querySelector('tosi-ins')).toBeNull()
        expect(ins.parentElement!.closest('tosi-ins')).toBeNull()
      }
      // and rejecting theirs leaves ours alone
      el.rejectChanges(all[0].getAttribute('data-change')!)
      expect(el.parts.doc.querySelector('p')!.textContent).toContain('cd')
    })

    test('ids produced in the same millisecond are still distinct', () => {
      const ids = new Set<string>()
      for (let i = 0; i < 1000; i++) ids.add(changeId())
      expect(ids.size).toBe(1000)
    })

    // THE GATE MUST NOT FAIL OPEN. `trackDeletion` had exactly one call site,
    // so every gesture below deleted raw: no <tosi-del>, no entry in
    // `changes`, and `rejectChanges()` could not bring the text back.
    const press = (el: TosijsStyledEditor, key: string): void => {
      el.parts.doc.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      )
    }

    test('a caret Backspace is tracked, not a raw delete', () => {
      const el = typing()
      press(el, 'Backspace')
      const del = el.parts.doc.querySelector('tosi-del')
      expect(del).not.toBeNull()
      expect(del!.textContent).toBe('d')
      expect(el.changes.length).toBe(1)
      // the text is still recoverable, which is the whole point
      el.rejectChanges()
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('hello world')
    })

    test('a caret Delete is tracked too', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>hello world</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const p = el.parts.doc.querySelector('p')!
      const text = p.firstChild as Text
      const range = document.createRange()
      range.setStart(text, 0)
      range.collapse(true)
      range.insertNode(el.selectable.createBounds())

      press(el, 'Delete')
      const del = el.parts.doc.querySelector('tosi-del')
      expect(del).not.toBeNull()
      expect(el.changes.length).toBe(1)
      el.rejectChanges()
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('hello world')
    })

    test('backspacing my OWN fresh typing really removes it', () => {
      // the documented carve-out: un-typing your own uncommitted proposal
      const el = typing()
      type(el, 'xy')
      press(el, 'Backspace')
      expect(el.parts.doc.querySelector('tosi-del')).toBeNull()
      expect(el.parts.doc.querySelector('tosi-ins')!.textContent).toBe('x')
    })

    test('a fully selected interior block is marked, not silently removed', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>one</p><p>two</p><p>three</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const middle = el.parts.doc.querySelectorAll('p')[1] as HTMLElement
      middle.classList.add('selected-block')

      el.deleteSelection()
      // the paragraph is still a paragraph — a <tosi-del> wrapped AROUND a <p>
      // would sit at document top level and make block() answer `tosi-del`
      expect(el.parts.doc.querySelectorAll('p').length).toBe(3)
      const del = middle.querySelector('tosi-del')
      expect(del).not.toBeNull()
      expect(del!.textContent).toBe('two')
      expect(el.parts.doc.querySelector('tosi-del > p')).toBeNull()
      expect(el.changes.length).toBe(1)
    })

    test('nothing leaves the document untracked on any delete gesture', () => {
      // The property, stated once: with tracking on, the text content of the
      // document never shrinks. It only gains strikethrough.
      const el = typing()
      const before = el.parts.doc.querySelector('p')!.textContent
      press(el, 'Backspace')
      press(el, 'Backspace')
      press(el, 'Delete')
      expect(el.parts.doc.querySelector('p')!.textContent).toBe(before)
    })

    test('a tracked block deletion resolves cleanly in both directions', () => {
      const mk = (): TosijsStyledEditor => {
        const el = tosijsStyledEditor() as TosijsStyledEditor
        container.appendChild(el)
        el.parts.doc.innerHTML = '<p>one</p><p>two</p><p>three</p>'
        el.changeAuthor = { id: 'alex', name: 'Alex' }
        el.trackChanges = true
        el.trackStructuralEdits = true
        ;(el.parts.doc.querySelectorAll('p')[1] as HTMLElement).classList.add(
          'selected-block'
        )
        el.deleteSelection()
        return el
      }
      const rejected = mk()
      rejected.rejectChanges()
      expect(rejected.parts.doc.textContent).toContain('two')
      expect(rejected.value).not.toMatch(/tosi-del|data-change/)

      const accepted = mk()
      accepted.acceptChanges()
      expect(accepted.parts.doc.textContent).not.toContain('two')
      expect(accepted.value).not.toMatch(/tosi-del|data-change/)
      // and the block goes with it — accepting a paragraph deletion must not
      // leave an empty paragraph standing where it was
      expect(accepted.parts.doc.querySelectorAll('p').length).toBe(2)
    })

    test('reviseWith cannot break out either — same guard, public path', async () => {
      // 0.5.1 shipped as the fix for this and was STILL exploitable here: the
      // guard was applied at the four write sites in the component and missed
      // the fifth in changes.ts, which is what `reviseWith` (public, documented)
      // goes through. Driven entirely through public API — `value` setter, so
      // past the sanitizer, then reviseWith.
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.value = '<style>p { color: red }</style><p>hello</p>'
      el.changeAuthor = {
        id: 'alex',
        name: 'A</style><img src=x onerror=boom()>',
      }
      await el.reviseWith((t) => t.replace('red', 'blue'))

      const html = el.value
      expect(html).not.toContain('<img')

      const second = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(second)
      second.value = html
      expect(second.parts.doc.querySelector('img')).toBeNull()
      expect(
        [...second.parts.doc.querySelectorAll('*')].some((e) =>
          e.hasAttribute('onerror')
        )
      ).toBe(false)
    })

    test('an author name cannot break out of a raw-text element', () => {
      // HTML attribute serialization escapes & and " but never <. Inside
      // <style>/<xmp>/<title>/<textarea> the contents re-parse as text, so a
      // `</style>` in an attribute terminates the element and the rest parses
      // as markup. docHTML IS the undo stack, so one undo re-parses it in the
      // same session — nothing external is needed.
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<style>p { color: red }</style><p>hello</p>'
      el.changeAuthor = {
        id: 'alex',
        name: 'A</style><img src=x onerror=boom()>',
      }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const style = el.parts.doc.querySelector('style')!
      const range = document.createRange()
      range.setStart(style.firstChild as Text, (style.textContent || '').length)
      range.collapse(true)
      el.selectable.removeBounds()
      range.insertNode(el.selectable.createBounds())
      press(el, 'Backspace')

      const html = el.value
      // The payload surviving as inert attribute TEXT is fine — what must not
      // happen is it closing the <style> early and becoming markup. (The real
      // closing tag is of course present, so assert the breakout signature and
      // the parsed result, not the substring.)
      expect(html).not.toContain('<img')

      // and it is still inert after a round trip, which is the step that
      // re-parses (docHTML is also the undo stack)
      const second = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(second)
      second.value = html
      expect(second.parts.doc.querySelector('img')).toBeNull()
      expect(
        [...second.parts.doc.querySelectorAll('*')].some((e) =>
          e.hasAttribute('onerror')
        )
      ).toBe(false)
      // exactly one <style>, i.e. the payload never terminated it early
      expect(second.parts.doc.querySelectorAll('style').length).toBe(1)
    })

    test('pasted change marks are re-stamped, not taken at their word', () => {
      // <tosi-ins> is a safe element, so the sanitizer passes it and its
      // attributes through. Taken at face value, `editor.changes` would report
      // attacker-supplied attribution as fact — and a pasted data-change can
      // collide with a live id, so accepting one silently accepts the other.
      const el = typing()
      const evt = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'clipboardData', {
        value: {
          getData: (t: string) =>
            t === 'text/html'
              ? '<tosi-ins data-change="chg-forged" data-author="ceo" data-author-name="The CEO" data-time="2001-01-01T00:00:00.000Z">approved</tosi-ins>'
              : 'approved',
          types: ['text/html', 'text/plain'],
        },
      })
      el.parts.doc.dispatchEvent(evt)

      const marks = [...el.parts.doc.querySelectorAll('tosi-ins')]
      expect(marks.length).toBeGreaterThan(0)
      for (const m of marks) {
        expect(m.getAttribute('data-author')).not.toBe('ceo')
        expect(m.getAttribute('data-author-name')).not.toBe('The CEO')
        expect(m.getAttribute('data-change')).not.toBe('chg-forged')
        expect(m.getAttribute('data-time')).not.toBe('2001-01-01T00:00:00.000Z')
      }
      expect(el.changes.every((c) => c.author === 'alex')).toBe(true)
    })

    test('an empty change id does not resolve every change', () => {
      // reachable from `row.dataset.changeId` on a row with no id
      const el = typing()
      type(el, 'abc')
      expect(el.changes.length).toBe(1)
      el.acceptChanges('')
      el.rejectChanges('')
      expect(el.changes.length).toBe(1)
    })

    test('merging the ends of a selection keeps the text in order', () => {
      // `while (first.firstChild) last.insertBefore(first.firstChild,
      // last.firstChild)` puts each node in FRONT of the previous one, so
      // `A <b>B</b> C<i>D</i>` + `tail` merged to `<i>D</i> C<b>B</b>A tail`.
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>A <b>B</b> C<i>D</i></p><p>tail</p>'
      const blocks = [...el.parts.doc.querySelectorAll('p')]
      blocks.forEach((p, i) => {
        p.classList.add(
          'selected-block',
          i === 0 ? 'first-block' : 'last-block'
        )
      })

      el.deleteSelection()
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('A B CDtail')
    })

    test('an annotation widget survives a delete that empties its block', () => {
      // End-to-end, not just the predicate: the destruction happened at the
      // CALL SITES. An annotation is exactly what the shipped `annotate`
      // command builds, and it carries the two classes EXTENSIBILITY.md tells
      // plugin authors to use.
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML =
        '<p>alpha</p><p>gamma<span class="annotation do-not-spanify not-selectable"><img src="note.svg"></span></p>'
      const blocks = [...el.parts.doc.querySelectorAll('p')]
      blocks.forEach((p, i) => {
        // `.first-block` / `.last-block` are what markBounds() sets on a real
        // selection. Without them EVERY block counts as interior and is
        // removed wholesale — a harness defect that looks exactly like the
        // product defect under test.
        p.classList.add('selected-block')
        p.classList.add(i === 0 ? 'first-block' : 'last-block')
        const span = document.createElement('span')
        span.className = 'selected'
        const text = p.firstChild as Text
        p.insertBefore(span, text)
        span.appendChild(text)
      })

      el.deleteSelection()
      expect(el.parts.doc.querySelector('img')).not.toBeNull()
      expect(el.parts.doc.querySelector('.annotation')).not.toBeNull()
    })

    test('splitting an insertion does not mint a PHANTOM change', () => {
      // The DOM extract algorithm clones a partially-contained child into the
      // fragment even when the extracted subrange is empty — so a caret at the
      // end of <b>quick</b> yields a tail of <tosi-ins c1><b></b></tosi-ins>.
      // Re-attached, that is a ghost row in `changes` sharing a LIVE id, which
      // accumulates and survives accept.
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML =
        '<p><tosi-ins data-change="c1" data-author="sam" data-session="other"><b>quick</b></tosi-ins></p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const b = el.parts.doc.querySelector('b')!
      const range = document.createRange()
      range.setStart(b.firstChild as Text, 5) // caret at the END of "quick"
      range.collapse(true)
      range.insertNode(el.selectable.createBounds())

      type(el, 'X')
      const ids = el.changes.map((c) => c.id)
      expect(ids.length).toBe(2)
      expect(new Set(ids).size).toBe(2)

      // and nothing empty is left behind once resolved
      el.acceptChanges()
      const emptyInlines = [...el.parts.doc.querySelectorAll('b')].filter(
        (b) => !b.firstChild
      )
      expect(emptyInlines.length).toBe(0)
      expect(el.value).not.toMatch(/tosi-ins|data-change/)
    })

    test('splitting an insertion does not drop a tail with no TEXT in it', () => {
      // extractContents() has already moved the tail out. Gating re-attachment
      // on textContent dropped an <img>/<br>/<hr> tail on the floor — no mark,
      // no entry in changes, no error. Reachable in one session: type,
      // insertImage, ArrowLeft, paste.
      // svg/video/canvas matter as much as img: the shared emptiness predicate
      // was a DENYLIST, so gating this line on it would have dropped exactly
      // these tails — the same content loss, one media kind over.
      for (const html of [
        '<img src="x.png">',
        '<br>',
        '<hr>',
        '<svg></svg>',
        '<video></video>',
        '<canvas></canvas>',
      ]) {
        const el = tosijsStyledEditor() as TosijsStyledEditor
        container.appendChild(el)
        el.parts.doc.innerHTML = `<p><tosi-ins data-change="c1" data-author="sam" data-session="other">keep${html}</tosi-ins></p>`
        el.changeAuthor = { id: 'alex', name: 'Alex' }
        el.trackChanges = true
        el.trackStructuralEdits = true
        const mark = el.parts.doc.querySelector('tosi-ins')!
        const range = document.createRange()
        range.setStart(mark.firstChild as Text, 4) // between "keep" and the element
        range.collapse(true)
        range.insertNode(el.selectable.createBounds())

        type(el, 'X')
        const tag = html.match(/<(\w+)/)![1]
        expect(el.parts.doc.querySelector(tag)).not.toBeNull()
        expect(el.parts.doc.querySelector('p')!.textContent).toContain('keepX')
      }
    })

    test('one delete gesture is ONE change, however many nodes it spans', () => {
      // README warns that finer granularity turns a rewritten sentence into
      // confetti, and the paste path already upholds that. Delete must too:
      // three ids for one paragraph means acceptChanges(middleId) can leave
      // text neither party proposed, reachable through the documented API.
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>the <b>quick</b> brown</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const p = el.parts.doc.querySelector('p')!
      for (const node of [...p.childNodes]) {
        const span = document.createElement('span')
        span.className = 'selected'
        p.insertBefore(span, node)
        span.appendChild(node)
      }
      el.deleteSelection()

      const ids = el.changes.filter((c) => c.kind === 'delete').map((c) => c.id)
      expect(ids.length).toBeGreaterThan(1)
      expect(new Set(ids).size).toBe(1)
    })

    test('repeated Backspace keeps deleting — the mark is not a wall', () => {
      const el = typing()
      press(el, 'Backspace')
      press(el, 'Backspace')
      press(el, 'Backspace')
      const deleted = [...el.parts.doc.querySelectorAll('tosi-del')]
        .map((d) => d.textContent)
        .join('')
      expect(deleted.length).toBe(3)
      expect(
        el.changes.filter((c) => c.kind === 'delete').length
      ).toBeGreaterThan(0)
      el.rejectChanges()
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('hello world')
    })

    test('a document opened with someone else s <tosi-del> is not dead at it', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML =
        '<p>keep<tosi-del data-change="c1" data-author="sam">gone</tosi-del></p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const p = el.parts.doc.querySelector('p')!
      p.appendChild(el.selectable.createBounds())

      press(el, 'Backspace')
      // it walked PAST the existing mark and took a real character
      expect(p.textContent).toBe('keepgone')
      const mine = [...p.querySelectorAll('tosi-del')].filter(
        (d) => d.getAttribute('data-author') === 'alex'
      )
      expect(mine.length).toBe(1)
      expect(mine[0].textContent).toBe('p')
    })

    test('accepting an inline delete of all a block s text keeps the block AND the caret', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>one</p><p>two</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const first = el.parts.doc.querySelector('p')!
      const text = first.firstChild as Text
      const span = document.createElement('span')
      span.className = 'selected'
      text.parentNode!.insertBefore(span, text)
      span.appendChild(text)
      first.appendChild(el.selectable.createBounds())

      el.deleteSelection()
      el.acceptChanges()

      // the paragraph was never deleted — only its text was
      expect(el.parts.doc.querySelectorAll('p').length).toBe(2)
      // and the editor still takes input, which is what actually broke
      expect(el.insertionPoint()).not.toBeNull()
    })

    test('typing mid-word inside another author s insertion lands mid-word', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML =
        '<p>A<tosi-ins data-change="c1" data-author="sam" data-session="other">QUICKBROWN</tosi-ins>Z</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const mark = el.parts.doc.querySelector('tosi-ins')!
      const range = document.createRange()
      range.setStart(mark.firstChild as Text, 5) // between QUICK and BROWN
      range.collapse(true)
      range.insertNode(el.selectable.createBounds())

      type(el, 'X')
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('AQUICKXBROWNZ')
      // still not nested, which was the point of the original fix
      for (const ins of el.parts.doc.querySelectorAll('tosi-ins')) {
        expect(ins.querySelector('tosi-ins')).toBeNull()
      }
      // and the other author's text is still attributed to them, in both halves
      const theirs = [...el.parts.doc.querySelectorAll('tosi-ins')].filter(
        (i) => i.getAttribute('data-author') === 'sam'
      )
      expect(theirs.map((i) => i.textContent).join('')).toBe('QUICKBROWN')
    })

    test('table row and column deletion do not bypass tracking', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML =
        '<ul class="editor-table" style="grid-template-columns: 1fr 1fr"><li>a1</li><li>b1</li><li>SECRET</li><li>b2</li></ul>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const cells = [...el.parts.doc.querySelectorAll('li')]
      cells[2].appendChild(el.selectable.createBounds())

      const refused: string[] = []
      el.addEventListener('structural-edit-refused', (e) => {
        refused.push((e as CustomEvent).detail.reason)
      })

      el.doCommand('deleteTableRow')
      // Structural: a grid table derives row/col from cellIndex, so there is
      // nothing a <tosi-del> could wrap without corrupting it. Refusing is the
      // house rule — what must NOT happen is the text leaving with no record.
      expect(el.parts.doc.textContent).toContain('SECRET')
      el.doCommand('deleteTableCol')
      expect(el.parts.doc.textContent).toContain('SECRET')

      // ...and it must REFUSE, not merely do nothing. These are live items in
      // the default menubar, so a silent no-op is a dead menu click — and
      // README promises the event by name for exactly these two commands.
      expect(refused).toEqual(['delete-table-row', 'delete-table-col'])
    })

    test('pasted markup cannot assert that it deletes a whole block', () => {
      // A tracked whole-block delete copied out of ANOTHER editor carries
      // data-block-delete, and kilpi is an attribute blocklist so data-* is
      // passed through verbatim. Left in place, acceptChanges() would delete
      // the pasting document's paragraph.
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>one</p><p></p><p>three</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      const empty = el.parts.doc.querySelectorAll('p')[1]
      empty.appendChild(el.selectable.createBounds())

      const evt = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'clipboardData', {
        value: {
          getData: (t: string) =>
            t === 'text/html'
              ? '<tosi-del data-change="x" data-author="sam" data-block-delete="">struck</tosi-del>'
              : 'struck',
          types: ['text/html', 'text/plain'],
        },
      })
      el.parts.doc.dispatchEvent(evt)
      const pasted = el.parts.doc.querySelector('tosi-del')!
      expect(pasted.hasAttribute('data-block-delete')).toBe(false)
      // and the insert side too — it changes what accepting does
      expect(pasted.hasAttribute('data-block-insert')).toBe(false)

      el.selectable.removeBounds()
      el.acceptChanges()
      expect(el.parts.doc.querySelectorAll('p').length).toBe(3)
    })

    test('a host can override a refusal with preventDefault', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML =
        '<ul class="editor-table" style="grid-template-columns: 1fr 1fr"><li>a1</li><li>b1</li><li>SECRET</li><li>b2</li></ul>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const cells = [...el.parts.doc.querySelectorAll('li')]
      cells[2].appendChild(el.selectable.createBounds())
      el.addEventListener('structural-edit-refused', (e) => e.preventDefault())

      el.doCommand('deleteTableRow')
      // the override actually performs the edit, rather than half-applying it
      expect(el.parts.doc.textContent).not.toContain('SECRET')
      expect(el.parts.doc.querySelectorAll('li').length).toBe(2)
    })

    test('checkSpelling does not kill a caret in a textless block', async () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>one</p><p></p>'
      el.spellChecker = () => new Set<string>()
      const empty = el.parts.doc.querySelectorAll('p')[1]
      empty.appendChild(el.selectable.createBounds())
      expect(el.insertionPoint()).not.toBeNull()

      await el.checkSpelling()

      // The host calls this on blur or before submit. Losing the caret here
      // reads as "the editor stopped accepting input", inside their app.
      expect(el.insertionPoint()).not.toBeNull()
      expect(el.parts.doc.querySelectorAll('.sel-end').length).toBe(1)
    })

    // --- STRUCTURAL edits: blocks out, blocks in ---------------------------
    // A change mark wraps content and a paragraph break is not content, so a
    // merge is recorded the brute-force way: both originals struck, one merged
    // block proposed, the gesture sharing one id the way a paste does.
    const twoParas = (): TosijsStyledEditor => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>Alpha.</p><p>Beta.</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      return el
    }
    const caretAtStartOfSecond = (el: TosijsStyledEditor): void => {
      const second = el.parts.doc.querySelectorAll('p')[1]
      const range = document.createRange()
      range.setStart(second.firstChild as Text, 0)
      range.collapse(true)
      el.selectable.removeBounds()
      range.insertNode(el.selectable.createBounds())
    }

    test('a block merge is recorded as two blocks out, one block in', () => {
      const el = twoParas()
      caretAtStartOfSecond(el)
      press(el, 'Backspace')

      const dels = [
        ...el.parts.doc.querySelectorAll('tosi-del[data-block-delete]'),
      ]
      const ins = el.parts.doc.querySelector('tosi-ins[data-block-insert]')
      expect(dels.map((d) => d.textContent)).toEqual(['Alpha.', 'Beta.'])
      expect(ins).not.toBeNull()
      expect(ins!.textContent).toBe('Alpha.Beta.')
      // ONE gesture, so ONE id — otherwise a reviewer could accept the
      // deletions and leave their replacement pending.
      expect(new Set(el.changes.map((c) => c.id)).size).toBe(1)
      expect(el.changes.length).toBe(3)
    })

    test('accepting a merge leaves one paragraph and no residue', () => {
      const el = twoParas()
      caretAtStartOfSecond(el)
      press(el, 'Backspace')
      el.acceptChanges()

      const paras = [...el.parts.doc.querySelectorAll('p')]
      expect(paras.length).toBe(1)
      expect(paras[0].textContent).toBe('Alpha.Beta.')
      expect(el.value).not.toMatch(/tosi-|data-change|data-block/)
      expect(el.insertionPoint()).not.toBeNull()
    })

    test('rejecting a merge restores both paragraphs and keeps the caret', () => {
      const el = twoParas()
      caretAtStartOfSecond(el)
      press(el, 'Backspace')
      el.rejectChanges()

      const paras = [...el.parts.doc.querySelectorAll('p')]
      expect(paras.map((p) => p.textContent)).toEqual(['Alpha.', 'Beta.'])
      expect(el.value).not.toMatch(/tosi-|data-change|data-block/)
      // the proposed block goes, so the caret has to be rescued out of it
      expect(el.insertionPoint()).not.toBeNull()
    })

    test('Delete at the end of a block merges forward, same shape', () => {
      const el = twoParas()
      const first = el.parts.doc.querySelector('p')!
      const text = first.firstChild as Text
      const range = document.createRange()
      range.setStart(text, text.data.length)
      range.collapse(true)
      el.selectable.removeBounds()
      range.insertNode(el.selectable.createBounds())

      press(el, 'Delete')
      expect(
        el.parts.doc.querySelector('tosi-ins[data-block-insert]')!.textContent
      ).toBe('Alpha.Beta.')
      expect(new Set(el.changes.map((c) => c.id)).size).toBe(1)
    })

    test('a cross-paragraph selection delete is tracked, not refused', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>keep1 cut1</p><p>cut2 keep2</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const ps = [...el.parts.doc.querySelectorAll('p')]
      ps[0].classList.add('selected-block', 'first-block')
      ps[1].classList.add('selected-block', 'last-block')
      const t1 = ps[0].firstChild as Text
      const t2 = ps[1].firstChild as Text
      const cut1 = t1.splitText(6)
      t2.splitText(4)
      for (const node of [cut1, t2]) {
        const sp = document.createElement('span')
        sp.className = 'selected'
        node.parentNode!.insertBefore(sp, node)
        sp.appendChild(node)
      }

      el.deleteSelection()
      // the proposed block reads as the deletion WOULD read once accepted
      expect(
        el.parts.doc.querySelector('tosi-ins[data-block-insert]')!.textContent
      ).toBe('keep1  keep2')
      expect(new Set(el.changes.map((c) => c.id)).size).toBe(1)

      el.acceptChanges()
      expect(el.parts.doc.querySelectorAll('p').length).toBe(1)
      // the deleted words are gone, and the kept words appear ONCE
      const text = el.parts.doc.querySelector('p')!.textContent!
      expect(text).toBe('keep1  keep2')
      expect(text).not.toContain('cut')
    })

    test('a partially struck block is still struck as a whole', () => {
      // The "already entirely deleted" guard tested element children, so
      // `<p>keep <tosi-del>cut</tosi-del></p>` looked fully deleted — the text
      // node is not an element child. The block was skipped and its surviving
      // text then appeared TWICE after accepting: once in the original, once in
      // the replacement.
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>keep1 cut1</p><p>cut2 keep2</p>'
      el.changeAuthor = { id: 'alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const ps = [...el.parts.doc.querySelectorAll('p')]
      ps[0].classList.add('selected-block', 'first-block')
      ps[1].classList.add('selected-block', 'last-block')
      const t1 = ps[0].firstChild as Text
      const t2 = ps[1].firstChild as Text
      const cut1 = t1.splitText(6)
      t2.splitText(4)
      for (const node of [cut1, t2]) {
        const sp = document.createElement('span')
        sp.className = 'selected'
        node.parentNode!.insertBefore(sp, node)
        sp.appendChild(node)
      }
      el.deleteSelection()
      // the precondition: both originals carry a block-scoped mark
      expect(
        el.parts.doc.querySelectorAll('tosi-del[data-block-delete]').length
      ).toBe(2)
      el.acceptChanges()
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('keep1  keep2')
    })

    test('rejecting an INLINE insertion leaves the caret in its paragraph', () => {
      // rescueCaretFrom fired for every insertion and hopped a level, so in a
      // single-block document the markers landed in `.touch-affordances` —
      // where `insertionPoint()` still answers non-null and the next keystroke
      // builds text into UI furniture.
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>Alpha.</p>'
      el.changeAuthor = { id: 'alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      el.parts.doc.querySelector('p')!.appendChild(el.selectable.createBounds())
      type(el, 'xy')
      el.rejectChanges()

      const ip = el.insertionPoint()
      expect(ip).not.toBeNull()
      expect(ip!.closest('.touch-affordances')).toBeNull()
      expect(ip!.closest('p')).not.toBeNull()
      expect(el.parts.doc.querySelector('p')!.textContent).toBe('Alpha.')
    })

    // Parameterised over BOTH keys deliberately. The single-key version of
    // this test was green while `forwardDelete` had no gate at all: the fix
    // had been pasted into `backspace` twice and into `forwardDelete` never,
    // and `grep -c` returning 2 looked like one per path.
    for (const key of ['Backspace', 'Delete'] as const) {
      for (const [label, markup] of [
        [
          'grid table',
          '<ul class="editor-table" style="grid-template-columns: 1fr 1fr"><li>a</li><li>b</li></ul>',
        ],
        ['plain list', '<ul><li>one</li><li>two</li></ul>'],
        [
          'footnote list',
          '<ol class="footnotes"><li class="footnote">Footnote text</li></ol>',
        ],
      ] as [string, string][]) {
        test(`UNTRACKED ${key} at a ${label} boundary destroys nothing`, () => {
          const el = tosijsStyledEditor() as TosijsStyledEditor
          container.appendChild(el)
          // Backspace looks back, Delete looks forward, so the paragraph goes
          // on the side the key will reach across.
          el.parts.doc.innerHTML =
            key === 'Backspace'
              ? `${markup}<p>Beta.</p>`
              : `<p>Beta.</p>${markup}`
          // trackChanges stays OFF — the shipped default
          const p = el.parts.doc.querySelector('p')!
          const text = p.firstChild as Text
          const range = document.createRange()
          range.setStart(text, key === 'Backspace' ? 0 : text.data.length)
          range.collapse(true)
          el.selectable.removeBounds()
          range.insertNode(el.selectable.createBounds())

          const listSelector = markup.startsWith('<ol') ? 'ol' : 'ul'
          const before = el.parts.doc.querySelector(listSelector)!.innerHTML
          const seen: string[] = []
          el.addEventListener('structural-edit-refused', (e) => {
            seen.push((e as CustomEvent).detail.reason)
          })

          press(el, key)
          press(el, key)
          press(el, key)

          // byte-identical: three presses used to empty a list item, and on a
          // grid table delete the whole table
          const list = el.parts.doc.querySelector(listSelector)
          expect(list).not.toBeNull()
          expect(list!.innerHTML).toBe(before)
          expect(el.parts.doc.querySelector('p')!.textContent).toBe('Beta.')
          expect(seen).toEqual([
            'merge-blocks-not-mergeable',
            'merge-blocks-not-mergeable',
            'merge-blocks-not-mergeable',
          ])
        })
      }
    }

    test('a pending change does not veto a merge, whoever made it', () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML =
        '<p>Alpha.</p><p><tosi-ins data-change="c1" data-author="sam" data-session="s9">theirs </tosi-ins>Beta.</p>'
      el.changeAuthor = { id: 'alex', name: 'Alex' }
      el.trackChanges = true
      el.trackStructuralEdits = true
      const seen: string[] = []
      el.addEventListener('structural-edit-refused', (e) => {
        seen.push((e as CustomEvent).detail.reason)
      })
      caretAtStartOfSecond(el)
      press(el, 'Backspace')

      expect(seen).toEqual([])
      // the proposal reads as the document reads NOW, which is what a reviewer
      // is being asked to compare against
      expect(
        el.parts.doc.querySelector('tosi-ins[data-block-insert]')!.textContent
      ).toBe('Alpha.theirs Beta.')
      // and THEIR change is untouched, still theirs, still resolvable alone
      const theirs = el.changes.filter((c) => c.author === 'sam')
      expect(theirs.length).toBe(1)
      expect(theirs[0].id).toBe('c1')
    })

    test('a merge and an earlier edit stay SEPARATE changes', () => {
      // Absorbing them into one id was the privilege being removed: your
      // typing was its own decision and stays its own decision.
      const el = twoParas()
      el.parts.doc
        .querySelectorAll('p')[1]
        .appendChild(el.selectable.createBounds())
      type(el, 'xy')
      const typingId = el.changes[0].id

      caretAtStartOfSecond(el)
      press(el, 'Backspace')

      const ids = new Set(el.changes.map((c) => c.id))
      expect(ids.size).toBe(2)
      expect(ids.has(typingId)).toBe(true)
      // still resolvable on its own
      el.rejectChanges(typingId)
      expect(el.changes.some((c) => c.id === typingId)).toBe(false)
      expect(el.changes.length).toBeGreaterThan(0)
    })

    test('a chain of merges never orphans a change or loses text', () => {
      // Dropping the earlier proposal instead of striking it left its id with
      // a delete half and NO insert half — a state no gesture produces — and
      // `acceptChanges(id1); rejectChanges(id2)` then lost Alpha and Beta from
      // a document with nothing pending. That drop was only safe while the
      // absorption mechanism re-stamped the earlier gesture, and absorption
      // was removed. Removing a mechanism means re-deriving what depended on
      // it.
      const build = (): TosijsStyledEditor => {
        const el = tosijsStyledEditor() as TosijsStyledEditor
        container.appendChild(el)
        el.parts.doc.innerHTML = '<p>Alpha.</p><p>Beta.</p><p>Gamma.</p>'
        el.changeAuthor = { id: 'alex', name: 'Alex' }
        el.trackChanges = true
        el.trackStructuralEdits = true
        const at = (p: Element): void => {
          const range = document.createRange()
          range.setStart(p.firstChild as Text, 0)
          range.collapse(true)
          el.selectable.removeBounds()
          range.insertNode(el.selectable.createBounds())
        }
        at(el.parts.doc.querySelectorAll('p')[1])
        press(el, 'Backspace')
        at(
          [...el.parts.doc.querySelectorAll('p')].find(
            (p) => p.textContent === 'Gamma.'
          )!
        )
        press(el, 'Backspace')
        return el
      }

      // NO ORPHAN: every change has both halves.
      const el = build()
      const ids = [...new Set(el.changes.map((c) => c.id))]
      expect(ids.length).toBe(2)
      for (const id of ids) {
        const kinds = el.changes.filter((c) => c.id === id).map((c) => c.kind)
        expect(kinds).toContain('delete')
        expect(kinds).toContain('insert')
      }

      // NO LOSS, in any resolution order. Duplication is still reachable by
      // rejecting a merge while accepting one built on top of it — that is a
      // visibly contradictory choice, and both proposals are on screen when it
      // is made. Losing a word is not a choice anyone made.
      const orders: Array<(e: TosijsStyledEditor, i: string[]) => void> = [
        (e) => e.acceptChanges(),
        (e) => e.rejectChanges(),
        (e, i) => {
          e.acceptChanges(i[0])
          e.rejectChanges(i[1])
        },
        (e, i) => {
          e.rejectChanges(i[0])
          e.acceptChanges(i[1])
        },
        (e, i) => {
          e.acceptChanges(i[1])
          e.rejectChanges(i[0])
        },
        (e, i) => {
          e.rejectChanges(i[1])
          e.acceptChanges(i[0])
        },
      ]
      for (const resolve of orders) {
        const e = build()
        resolve(e, [...new Set(e.changes.map((c) => c.id))])
        const text = e.parts.doc.textContent!
        for (const word of ['Alpha.', 'Beta.', 'Gamma.']) {
          expect(text).toContain(word)
        }
        expect(e.changes.length).toBe(0)
        expect(e.value).not.toMatch(/tosi-|data-change|data-block/)
      }
    })

    test('a merge with a list or a grid table is refused, not attempted', () => {
      // v0.5.0 refused every cross-block merge, so replacing that blanket
      // refusal silently widened what the editor would attempt: joining a grid
      // table to a paragraph accepted to a document with the paragraph's text
      // GONE, and joining a plain list produced loose text inside <ul>.
      for (const before of [
        '<ul class="editor-table" style="grid-template-columns: 1fr 1fr"><li>a</li><li>b</li></ul>',
        '<ul><li>one</li><li>two</li></ul>',
      ]) {
        const el = tosijsStyledEditor() as TosijsStyledEditor
        container.appendChild(el)
        el.parts.doc.innerHTML = `${before}<p>Beta.</p>`
        el.changeAuthor = { id: 'alex' }
        el.trackChanges = true
        el.trackStructuralEdits = true
        const seen: string[] = []
        el.addEventListener('structural-edit-refused', (e) => {
          seen.push((e as CustomEvent).detail.reason)
        })
        const p = el.parts.doc.querySelector('p')!
        const range = document.createRange()
        range.setStart(p.firstChild as Text, 0)
        range.collapse(true)
        el.selectable.removeBounds()
        range.insertNode(el.selectable.createBounds())

        press(el, 'Backspace')
        expect(seen).toEqual(['merge-blocks-not-mergeable'])
        expect(el.parts.doc.querySelector('[data-block-insert]')).toBeNull()
        // and the paragraph's text is still in the document
        expect(el.parts.doc.textContent).toContain('Beta.')
      }
    })

    test('a deletion and its replacement get DIFFERENT ids', () => {
      // Typing over a selection deletes and inserts inside ONE synchronous
      // handler, so `Date.now()` alone collides. A collision means
      // acceptChanges(deletionId) also accepts the replacement, and a
      // reviewer cannot accept a deletion and reject what replaced it.
      const el = typing()
      const p = el.parts.doc.querySelector('p')!
      const text = p.firstChild as Text
      const span = document.createElement('span')
      span.className = 'selected'
      text.parentNode!.insertBefore(span, text)
      span.appendChild(text)
      el.deleteSelection()
      type(el, 'z')

      const ids = el.changes.map((c) => c.id)
      expect(ids.length).toBeGreaterThan(1)
      expect(new Set(ids).size).toBe(ids.length)
    })

    test('a later SESSION does not extend an earlier insertion', () => {
      const first = typing()
      type(first, 'ab')
      const html = first.value

      // reopen the same document as the same author, new session
      const second = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(second)
      second.parts.doc.innerHTML = html
      second.changeAuthor = { id: 'alex', name: 'Alex' }
      second.trackChanges = true
      // caret inside the EXISTING insertion from last time. Clear first: the
      // serialization still carries the previous editor's caret (see TODO —
      // `value` leaks selection chrome), and two carets would make this test
      // about that instead of about sessions.
      second.selectable.removeBounds()
      const existing = second.parts.doc.querySelector('tosi-ins')!
      existing.appendChild(second.selectable.createBounds())
      type(second, 'cd')

      const ins = [...second.parts.doc.querySelectorAll('tosi-ins')]
      expect(ins.length).toBe(2)
      expect(ins[0].getAttribute('data-session')).not.toBe(second.sessionId)
      expect(ins[1].getAttribute('data-session')).toBe(second.sessionId)
    })

    test('deleting a selection wraps it instead of removing it', () => {
      const el = typing()
      const p = el.parts.doc.querySelector('p')!
      const text = p.firstChild as Text
      const span = document.createElement('span')
      span.className = 'selected'
      text.parentNode!.insertBefore(span, text)
      span.appendChild(text)

      el.deleteSelection()
      const del = el.parts.doc.querySelector('tosi-del')
      expect(del).not.toBeNull()
      expect(del!.textContent).toContain('hello world')
      expect(del!.getAttribute('data-author')).toBe('alex')
    })

    test('deleting my own uncommitted typing really removes it', () => {
      const el = typing()
      type(el, 'abc')
      const ins = el.parts.doc.querySelector('tosi-ins')!
      const inner = ins.firstChild as Text
      const span = document.createElement('span')
      span.className = 'selected'
      inner.parentNode!.insertBefore(span, inner)
      span.appendChild(inner)

      el.deleteSelection()
      // no deletion mark: un-typing your own proposal is not a proposal
      expect(el.parts.doc.querySelector('tosi-del')).toBeNull()
      expect(el.parts.doc.textContent).not.toContain('abc')
    })

    const pasteInto = (el: TosijsStyledEditor, html: string): void => {
      const data = {
        getData: (t: string) => (t === 'text/html' ? html : 'plain'),
        types: ['text/html', 'text/plain'],
      }
      const evt = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'clipboardData', { value: data })
      el.parts.doc.dispatchEvent(evt)
    }

    test('a paste is ONE change, not one per word', () => {
      const el = typing()
      pasteInto(el, 'several pasted words here')
      const ins = [...el.parts.doc.querySelectorAll('tosi-ins')]
      expect(ins.length).toBe(1)
      expect(ins[0].textContent).toBe('several pasted words here')
      expect(ins[0].getAttribute('data-author')).toBe('alex')
    })

    test('a paste is its own change even mid-typing-run', () => {
      const el = typing()
      type(el, 'ab')
      pasteInto(el, 'PASTED')
      const ins = [...el.parts.doc.querySelectorAll('tosi-ins')]
      // the typing run and the paste are separately reviewable
      expect(ins.length).toBe(2)
      expect(ins.map((i) => i.textContent)).toContain('PASTED')
    })

    test('pasted markup is still sanitized before it is marked', () => {
      const el = typing()
      pasteInto(el, '<img src=x onerror="boom()">ok')
      expect(el.value).not.toMatch(/onerror/i)
      expect(el.parts.doc.querySelector('tosi-ins')).not.toBeNull()
    })

    test('rejecting a paste removes it entirely', () => {
      const el = typing()
      pasteInto(el, 'unwanted')
      el.rejectChanges()
      expect(el.parts.doc.querySelector('p')!.textContent).not.toContain(
        'unwanted'
      )
      expect(el.changes.length).toBe(0)
    })

    test('cut wraps rather than removes, and leaves no residue once resolved', () => {
      const el = typing()
      const p = el.parts.doc.querySelector('p')!
      const text = p.firstChild as Text
      const span = document.createElement('span')
      span.className = 'selected'
      text.parentNode!.insertBefore(span, text)
      span.appendChild(text)

      el.parts.doc.dispatchEvent(
        new Event('cut', { bubbles: true, cancelable: true })
      )
      const del = el.parts.doc.querySelector('tosi-del')
      expect(del).not.toBeNull()
      expect(del!.textContent).toContain('hello world')

      // accepting a cut really removes it, and leaves nothing behind
      el.acceptChanges()
      expect(el.value).not.toMatch(/tosi-del/)
      expect(el.value).not.toMatch(/data-change/)
    })

    test('resolved changes leave NO history in the document', async () => {
      const el = typing()
      type(el, 'abc')
      pasteInto(el, 'def')
      expect(el.changes.length).toBe(2)

      el.acceptChanges()
      const html = el.value
      expect(html).not.toMatch(
        /tosi-ins|tosi-del|data-change|data-author|data-session/
      )
      // and the text is fully normalized, not left fragmented
      const p = el.parts.doc.querySelector('p')!
      expect(p.querySelectorAll('*').length).toBe(
        p.querySelectorAll('.sel-start, .sel-end').length
      )
    })

    test('a failing proofreader does not leave the document outside undo', async () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>one bad</p><p>two bad</p>'
      const formValues: string[] = []
      el.internals = {
        setValidity: () => {},
        setFormValue: (v: string) => {
          formValues.push(v)
        },
      } as unknown as ElementInternals

      let calls = 0
      await expect(
        el.reviseWith((text) => {
          calls++
          if (calls > 1) throw new Error('proofreader died')
          return text.replace('bad', 'good')
        })
      ).rejects.toThrow('proofreader died')

      // what WAS applied before the failure is real, so it has to be
      // recorded: the form value must reflect the half-revised document, not
      // the pre-revise HTML.
      expect(formValues.length).toBeGreaterThan(0)
      expect(formValues[formValues.length - 1]).toContain('good')
    })

    test('a huge proofreader response does not build a huge LCS table', () => {
      // One side of this diff is a REMOTE RESPONSE. 16k tokens measured at
      // 1.7s / +1.2GB synchronously on the main thread. Past the cap the diff
      // degrades to one delete + one insert, which is coarser but correct.
      const shared = 'the quick brown fox jumps over the lazy dog'
      // under the cap the shared prefix survives as a `same` run
      expect(diffWords(shared, shared + ' extra').map((o) => o.op)).toContain(
        'same'
      )
      // over it, no `same` at all — proof the table was never built
      const huge = shared + ' ' + 'x '.repeat(MAX_DIFF_TOKENS + 10)
      const ops = diffWords(shared, huge)
      expect(ops.map((o) => o.op)).toEqual(['delete', 'insert'])
    })

    test('a caret inside a word does not fragment what the proofreader sees', async () => {
      const el = tosijsStyledEditor() as TosijsStyledEditor
      container.appendChild(el)
      el.parts.doc.innerHTML = '<p>The quick brown fox jumps.</p>'
      const p = el.parts.doc.querySelector('p')!
      const marker = document.createElement('span')
      marker.className = 'sel-end caret'
      const range = document.createRange()
      range.setStart(p.firstChild as Text, 12) // "The quick br|own fox jumps."
      range.collapse(true)
      range.insertNode(marker)
      expect(p.childNodes.length).toBeGreaterThan(1)

      const sent: string[] = []
      await el.reviseWith((text) => {
        sent.push(text)
        return text
      })
      // ONE whole sentence, not two fragments split mid-word
      expect(sent).toEqual(['The quick brown fox jumps.'])
    })

    test('tracked edits are ordinary changes — reviewable and resolvable', () => {
      const el = typing()
      type(el, 'xyz')
      expect(el.changes.length).toBe(1)
      expect(el.changes[0].kind).toBe('insert')
      expect(el.changes[0].authorName).toBe('Alex')
      el.rejectChanges()
      expect(el.parts.doc.querySelector('p')!.textContent).not.toContain('xyz')
    })
  })

  describe('selectedBlocks', () => {
    test('returns empty array when nothing selected', () => {
      const el = tosijsStyledEditor({}, '<p>Test</p>') as TosijsStyledEditor
      container.appendChild(el)
      // Clear any selection marks
      for (const mark of el.parts.doc.querySelectorAll('.selected-block')) {
        mark.classList.remove('selected-block')
      }
      expect(el.selectedBlocks().length).toBe(0)
    })
  })

  describe('undo/redo', () => {
    test('updateUndo initializes on first call', () => {
      const el = tosijsStyledEditor({}, '<p>Test</p>') as TosijsStyledEditor
      container.appendChild(el)
      // Undo was initialized in connectedCallback
      // Should not throw when called again
      el.updateUndo('new')
    })

    test('undo restores previous state', () => {
      const el = tosijsStyledEditor({}, '<p>Original</p>') as TosijsStyledEditor
      container.appendChild(el)

      // Make a change
      el.parts.doc.innerHTML = '<p>Changed</p>'
      el.updateUndo('new')

      // Undo
      el.updateUndo('undo')
      expect(el.parts.doc.innerHTML).toContain('Original')
    })

    test('redo restores undone state', () => {
      const el = tosijsStyledEditor({}, '<p>Original</p>') as TosijsStyledEditor
      container.appendChild(el)

      el.parts.doc.innerHTML = '<p>Changed</p>'
      el.updateUndo('new')

      el.updateUndo('undo')
      expect(el.parts.doc.innerHTML).toContain('Original')

      el.updateUndo('redo')
      expect(el.parts.doc.innerHTML).toContain('Changed')
    })
  })

  /*
  MOVING THE EDITOR (board #4737).

  `connectedCallback` runs on every insertion, and it used to hold the whole of
  construction, so re-parenting the editor built a second of everything and left
  the first set in the document: `value` grew ~750 characters per move, the
  stale `.touch-affordances` div serialized into it, the new bounds pair landed
  INSIDE that stale div (the initial-bounds query matches a `div`), and
  `updateUndo('init')` wiped the undo history.

  The last test here is the one that guards the TEMPTING WRONG FIX — wrapping
  the whole callback in `if (!this.isInitialized)`. That stops the growth and
  leaves a moved editor dead to the mouse, because `disconnectedCallback`
  removed the Selectable's listeners on the way out and nothing puts them back.
  */
  describe('moving the editor in the DOM', () => {
    const move = (el: HTMLElement): void => {
      const elsewhere = document.createElement('div')
      document.body.appendChild(elsewhere)
      elsewhere.appendChild(el) // disconnect + connect
      container.appendChild(el) // and back
      elsewhere.remove()
    }

    test('leaves value and the editor own chrome alone', () => {
      const el = tosijsStyledEditor({
        value: '<p>one</p><p>two</p>',
      }) as TosijsStyledEditor
      container.appendChild(el)

      const before = el.value
      const blocksBefore = el.parts.doc.children.length
      move(el)

      expect(el.value).toBe(before)
      expect(el.parts.doc.children.length).toBe(blocksBefore)
      expect(
        el.parts.doc.querySelectorAll('.touch-affordances').length
      ).toBe(1)
      expect(el.parts.doc.querySelectorAll('.sel-start').length).toBe(1)
      expect(el.parts.doc.querySelectorAll('.sel-end').length).toBe(1)
      expect(
        el.shadowRoot!.querySelectorAll('.touch-lozenge').length
      ).toBe(1)
      // The bounds belong in the text, never inside the affordances div.
      expect(el.parts.doc.querySelector('.touch-affordances .sel-start')).toBe(
        null
      )
    })

    test('keeps the undo history', () => {
      const el = tosijsStyledEditor({
        value: '<p>Original</p>',
      }) as TosijsStyledEditor
      container.appendChild(el)

      el.parts.doc.innerHTML = '<p>Changed</p>'
      el.updateUndo('new')

      move(el)

      el.updateUndo('undo')
      expect(el.parts.doc.innerHTML).toContain('Original')
    })

    test('leaves the selection listeners attached', () => {
      const el = tosijsStyledEditor({
        value: '<p>one</p>',
      }) as TosijsStyledEditor
      container.appendChild(el)
      move(el)

      // happy-dom has no `Touch` constructor; the handler reads only `touches`.
      const evt = new Event('touchstart', { bubbles: true, cancelable: true })
      Object.defineProperty(evt, 'touches', {
        value: [{ clientX: 5, clientY: 5 }],
      })
      el.parts.doc.querySelector('p')!.dispatchEvent(evt)

      expect(el.selectable.touchMode).toBe(true)
    })
  })
})

/**
 * `lozengePlacement` — where the condensed action lozenge goes (#3104).
 *
 * **This replaces `menuAffordanceX` and its six tests, which are deleted
 * rather than carried.** That function's whole job was keeping a
 * SELECTION-centred menu off the start handle, because the two shared a row and
 * a selection narrower than one handle put them on top of each other (reported
 * from an iPhone, fixed in 0.6.0). Centring on the PAGE makes the overlap
 * unreachable, so the guard has no need left — and a guard kept past its need
 * is a rule the next reader cannot explain. iOS centres on the page, which is
 * what made the question worth asking at all.
 *
 * Pure maths, so it is testable without layout. The thing that is NOT testable
 * here is whether the measured selection rects are right; that is the browser
 * lane's job (`browser-tests/affordances.test.ts`).
 */
describe('lozengePlacement', () => {
  const SIZE = { width: 300, height: 44 }
  const PAGE = { left: 0, top: 0, right: 800, bottom: 600 }

  test('centred on the PAGE, not on the selection', () => {
    const narrow = lozengePlacement({ top: 300, bottom: 320 }, SIZE, PAGE)
    const wide = lozengePlacement({ top: 300, bottom: 320 }, SIZE, PAGE)
    // Same page, same answer, whatever the selection is doing horizontally —
    // which the signature enforces by not taking an x at all.
    expect(narrow.x).toBe(250)
    expect(wide.x).toBe(250)
  })

  test('above the selection when there is room', () => {
    const { y, side } = lozengePlacement({ top: 300, bottom: 320 }, SIZE, PAGE)
    expect(side).toBe('above')
    expect(y).toBe(300 - LOZENGE_GAP - SIZE.height)
  })

  test('below it when there is not', () => {
    // 20px from the top: no room for a 44px lozenge above.
    const { y, side } = lozengePlacement({ top: 20, bottom: 40 }, SIZE, PAGE)
    expect(side).toBe('below')
    expect(y).toBe(40 + LOZENGE_GAP)
  })

  test('above again near the BOTTOM edge', () => {
    const { y, side } = lozengePlacement({ top: 560, bottom: 580 }, SIZE, PAGE)
    expect(side).toBe('above')
    expect(y).toBe(560 - LOZENGE_GAP - SIZE.height)
  })

  test('THE PROPERTY: it never overlaps the selection, at any y', () => {
    // One example per side proves the two branches; this proves the contract.
    for (let top = 0; top <= 560; top += 4) {
      const sel = { top, bottom: top + 20 }
      const { y, side } = lozengePlacement(sel, SIZE, PAGE)
      const overlaps = y < sel.bottom && y + SIZE.height > sel.top
      expect(overlaps).toBe(false)
      // And the side it reports is the side it actually used.
      expect(side).toBe(y < sel.top ? 'above' : 'below')
    }
  })

  test('always inside the visible band, so it can always be tapped', () => {
    for (let top = 0; top <= 600; top += 4) {
      const { x, y } = lozengePlacement({ top, bottom: top + 20 }, SIZE, PAGE)
      expect(y).toBeGreaterThanOrEqual(PAGE.top)
      expect(y + SIZE.height).toBeLessThanOrEqual(PAGE.bottom)
      expect(x).toBeGreaterThanOrEqual(PAGE.left)
      expect(x + SIZE.width).toBeLessThanOrEqual(PAGE.right)
    }
  })

  test('a scrolled document places in the same coordinates as the text', () => {
    // `bounds` is the VISIBLE band in doc coordinates, so a scrolled document
    // moves the band rather than needing a second rule. Passing the unscrolled
    // box instead would park the lozenge off screen.
    const scrolled = { left: 0, top: 1000, right: 800, bottom: 1600 }
    const { y, side } = lozengePlacement(
      { top: 1300, bottom: 1320 },
      SIZE,
      scrolled
    )
    expect(side).toBe('above')
    expect(y).toBe(1300 - LOZENGE_GAP - SIZE.height)
  })

  test('a lozenge wider than the page sits at its left edge, not off it', () => {
    const { x } = lozengePlacement(
      { top: 300, bottom: 320 },
      { width: 900, height: 44 },
      PAGE
    )
    expect(x).toBe(0)
  })

  test('taller than the viewport: the side with more room, still on screen', () => {
    // The one case with no clean answer — the selection's first and last lines
    // are both off screen. It must still be reachable.
    const tall = { top: -200, bottom: 590 }
    const { y, side } = lozengePlacement(tall, SIZE, PAGE)
    expect(side).toBe('below')
    expect(y).toBeGreaterThanOrEqual(PAGE.top)
    expect(y + SIZE.height).toBeLessThanOrEqual(PAGE.bottom)
  })
})

/**
 * B-1 from `reviews/0.6.0-pre-release.md`: one Backspace in a document with a
 * footnote permanently corrupted the footnote list.
 *
 * `resolvedClone` copies a merged block's children into the `<tosi-ins>`
 * proposal, so a `<tosi-footnote data-footnote="k">` exists TWICE while the
 * merge is pending — once struck, once proposed. That is correct: both halves
 * are content a reviewer must see. What was not correct is what
 * `renumberFootnotes` did with it. It keyed its `existing` map by
 * `data-footnote` and deleted the entry after the first reference, so the
 * second reference found nothing and minted a duplicate `<li>` — same
 * `data-footnote`, same `id` (invalid DOM, two anchor targets for one href),
 * carrying the placeholder text. The duplicate had been APPENDED rather than
 * left in `existing`, so the orphan sweep at the end never reaped it: it
 * survived accept, reject and an explicit renumber, and reached `value`.
 *
 * The rule is one `<li>` per `data-footnote`, and repeated references to one
 * note share its number — which is ordinary footnote behaviour, and also makes
 * the same corruption unreachable by pasting a copied reference.
 */
describe('a tracked merge over a footnote', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const flush = async (): Promise<void> => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  /** A real keydown, as the tracked-change tests do it. */
  const press = (el: TosijsStyledEditor, key: string): void => {
    el.parts.doc.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  /** Two paragraphs, a real footnote in the second, caret at its start. */
  const build = (): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.parts.doc.innerHTML = '<p>Alpha.</p><p>Beta.</p>'
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    const second = el.parts.doc.querySelectorAll('p')[1]
    const caret = document.createElement('span')
    caret.className = 'sel-end caret'
    second.appendChild(caret)
    el.doCommand('insertFootnote The important note')
    return el
  }

  const atStartOfSecondParagraph = (el: TosijsStyledEditor): void => {
    const second = [...el.parts.doc.querySelectorAll('p')].find((p) =>
      p.textContent?.startsWith('Beta.')
    )!
    const range = document.createRange()
    range.setStart(second.firstChild as Text, 0)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
  }

  const items = (el: TosijsStyledEditor): Element[] => [
    ...el.parts.doc.querySelectorAll('li.footnote'),
  ]

  const keyCounts = (el: TosijsStyledEditor): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const li of items(el)) {
      const key = li.getAttribute('data-footnote') ?? '?'
      out[key] = (out[key] ?? 0) + 1
    }
    return out
  }

  const mergeOverTheFootnote = async (
    el: TosijsStyledEditor
  ): Promise<void> => {
    el.trackChanges = true
    el.trackStructuralEdits = true
    atStartOfSecondParagraph(el)
    press(el, 'Backspace')
    await flush()
  }

  // PRECONDITION. If the fixture does not actually produce two references to
  // one key, every assertion below is about a situation that never arose.
  test('the merge really does duplicate the reference', async () => {
    const el = build()
    await flush()
    expect(items(el).length).toBe(1)
    await mergeOverTheFootnote(el)
    const refs = [
      ...el.parts.doc.querySelectorAll('tosi-footnote[data-footnote]'),
    ].filter((r) => !r.closest('.footnotes'))
    expect(refs.length).toBe(2)
    expect(refs[0].getAttribute('data-footnote')).toBe(
      refs[1].getAttribute('data-footnote')
    )
  })

  test('one list item per footnote while the merge is pending', async () => {
    const el = build()
    await flush()
    await mergeOverTheFootnote(el)
    expect(Object.values(keyCounts(el))).toEqual([1])
  })

  test('the two references to one note share its number', async () => {
    const el = build()
    await flush()
    await mergeOverTheFootnote(el)
    const nums = [...el.parts.doc.querySelectorAll('tosi-footnote a')]
      .filter((a) => !a.closest('.footnotes'))
      .map((a) => a.textContent)
    expect(nums).toEqual(['1', '1'])
  })

  test('no placeholder is minted, and the real note survives', async () => {
    const el = build()
    await flush()
    await mergeOverTheFootnote(el)
    const texts = items(el).map((li) => li.textContent)
    expect(texts).toEqual(['The important note'])
    expect(el.value).not.toContain('Footnote text')
  })

  for (const resolve of ['accept', 'reject'] as const) {
    test(`and after ${resolve}, the list is still clean`, async () => {
      const el = build()
      await flush()
      await mergeOverTheFootnote(el)
      if (resolve === 'accept') el.acceptChanges()
      else el.rejectChanges()
      await flush()
      expect(Object.values(keyCounts(el))).toEqual([1])
      expect(items(el).map((li) => li.textContent)).toEqual([
        'The important note',
      ])
      expect(el.value).not.toContain('Footnote text')
    })
  }

  test('an explicit renumber does not resurrect a duplicate', async () => {
    const el = build()
    await flush()
    await mergeOverTheFootnote(el)
    el.acceptChanges()
    await flush()
    el.doCommand('renumberFootnotes')
    await flush()
    expect(Object.values(keyCounts(el))).toEqual([1])
  })

  // NARROW, and worth saying so: this covers THIS fixture, where the only `id`
  // is the footnote's `<li>` and one-item-per-key is what keeps it unique. It
  // is NOT coverage of id uniqueness during a pending merge in general — a
  // proposal still duplicates every `id` in the merged block for as long as it
  // stays pending (board #3090). Stripping ids from the clone to fix that
  // destroyed them on accept instead, which is why the general case is a
  // planned change to resolution rather than something this test guards.
  test('the footnote id stays unique in this fixture', async () => {
    const el = build()
    await flush()
    await mergeOverTheFootnote(el)
    const ids = [...el.parts.doc.querySelectorAll('[id]')].map((e) => e.id)
    expect(ids.length).toBe(new Set(ids).size)
  })
})

/**
 * M-2 from `reviews/0.6.0-pre-release.md`: `stickySelection` was a plain field
 * assigned to the `Selectable` once, in `connectedCallback`. Every write after
 * that was silently inert while its own JSDoc promised it "can be changed at
 * any time" — so a host's "snap selection to words" toggle would have been a
 * dead control, and the attribute form did nothing at all.
 *
 * Nothing caught it because every existing test sets
 * `Selectable.stickySelection` directly, so the component seam was never
 * crossed and deleting the forwarding line left the suite green. These tests
 * cross it deliberately, in both directions.
 */
describe('stickySelection crosses the component seam', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  test('the default is touch, and it reaches the Selectable', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    expect(el.stickySelection).toBe('touch')
    expect(el.selectable.stickySelection).toBe('touch')
  })

  // THE BUG. A write after connection used to update the component field and
  // leave the Selectable on its old value.
  test('a write AFTER connection reaches the Selectable', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.stickySelection = 'always'
    expect(el.selectable.stickySelection).toBe('always')
    el.stickySelection = 'never'
    expect(el.selectable.stickySelection).toBe('never')
  })

  test('a write BEFORE connection survives connection', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    el.stickySelection = 'never'
    expect(el.stickySelection).toBe('never')
    container.appendChild(el)
    expect(el.selectable.stickySelection).toBe('never')
  })

  test('the creator form works, which is how a host would set it', () => {
    const el = tosijsStyledEditor({
      stickySelection: 'always',
    }) as TosijsStyledEditor
    container.appendChild(el)
    expect(el.selectable.stickySelection).toBe('always')
  })

  test('reading it back reports what the Selectable will actually do', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    // Set on the Selectable directly, as every other test in this file does.
    // The component must not report a stale answer.
    el.selectable.stickySelection = 'never'
    expect(el.stickySelection).toBe('never')
  })
})

/**
 * M-1 from `reviews/0.6.0-pre-release.md`: the `merge-blocks-not-mergeable`
 * refusal is **not overridable**, and now says so in one place.
 *
 * It was accidentally non-overridable, which is worse than either answer:
 * `refuseIfUnmergeable` discarded `refuseStructural`'s return, and the only
 * code that read it had become unreachable — by the time it ran, the guard had
 * already proved the pair mergeable. So the code appeared to honour
 * `preventDefault()` and could not, while README promised it performed the edit
 * untracked. The three paths also disagreed: the selection path honoured the
 * override by deleting raw and untracked, which lost tracking of everything
 * that COULD be tracked and still did not merge.
 *
 * The contract follows from where the guard fires: it is about valid DOM, not
 * review policy, and it fires with `trackChanges` OFF, where "perform it
 * untracked" means nothing.
 */
describe('the unmergeable-blocks refusal is final', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const press = (el: TosijsStyledEditor, key: string): void => {
    el.parts.doc.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  /**
   * A list and a paragraph: the pair `canMergeBlocks` rejects.
   *
   * The ORDER depends on the key, so the gesture always reaches across the
   * boundary from OUTSIDE the list. Delete from the end of the last `<li>` does
   * not reach this code at all — the list-item handling takes it first — and
   * that reads as "no refusal fired", which is how this fixture was wrong the
   * first time.
   */
  const build = (tracking: boolean, key = 'Backspace'): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.parts.doc.innerHTML =
      key === 'Backspace'
        ? '<ul><li>one</li><li>two</li></ul><p>Beta.</p>'
        : '<p>Beta.</p><ul><li>one</li><li>two</li></ul>'
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = tracking
    return el
  }

  const caretAt = (
    el: TosijsStyledEditor,
    node: Node,
    offset: number
  ): void => {
    const range = document.createRange()
    range.setStart(node, offset)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
  }

  /** The document with selection markers stripped, for byte comparison. */
  const shape = (el: TosijsStyledEditor): string =>
    el.parts.doc.innerHTML.replace(
      /<span class="sel-(start|end)[^"]*"><\/span>/g,
      ''
    )

  for (const tracking of [false, true]) {
    for (const [key, where] of [
      ['Backspace', 'start of the paragraph after a list'],
      ['Delete', 'end of the paragraph before a list'],
    ] as const) {
      test(`${key} at the ${where} refuses even with preventDefault (tracking ${
        tracking ? 'on' : 'off'
      })`, () => {
        const el = build(tracking, key)
        const reasons: string[] = []
        el.addEventListener('structural-edit-refused', (evt) => {
          reasons.push((evt as CustomEvent).detail.reason)
          evt.preventDefault()
        })

        const p = el.parts.doc.querySelector('p')!
        const text = p.firstChild as Text
        caretAt(el, text, key === 'Backspace' ? 0 : text.data.length)
        const before = shape(el)
        press(el, key)

        // The refusal is announced — observability is not what changed.
        expect(reasons).toEqual(['merge-blocks-not-mergeable'])
        // And nothing happened, despite preventDefault().
        expect(shape(el)).toBe(before)
        expect(el.changes.length).toBe(0)
      })
    }
  }

  // M-2: the selection path's refusal sat BELOW the `!trackChanges` early
  // return, so with the shipped default the same gesture dispatched nothing.
  // The keystroke cases above loop over both modes; this one did not, which is
  // why it was invisible. Nothing was destroyed — the observability was.
  for (const tracking of [false, true]) {
    test(`a cross-block selection delete announces the refusal (tracking ${
      tracking ? 'on' : 'off'
    })`, () => {
      const el = build(tracking)
      const lis = el.parts.doc.querySelectorAll('li')
      const p = el.parts.doc.querySelector('p')!
      el.selectable.removeBounds()
      const start = document.createElement('span')
      start.className = 'sel-start'
      const end = document.createElement('span')
      end.className = 'sel-end caret'
      lis[lis.length - 1].appendChild(start)
      p.appendChild(end)
      el.selectable.extendSelection()

      const reasons: string[] = []
      el.addEventListener('structural-edit-refused', (evt) =>
        reasons.push((evt as CustomEvent).detail.reason)
      )
      el.deleteSelection()
      expect(reasons).toEqual(['merge-blocks-not-mergeable'])

      // And the bad merge still does not happen — asserted as the thing the
      // guard exists to PREVENT rather than as block survival. Untracked, the
      // fully selected `<p>` is emptied and goes, which is the delete doing its
      // job, not a merge; the list is what must not absorb loose text.
      const list = el.parts.doc.querySelector('ul')
      expect(list).not.toBeNull()
      const looseText = [...list!.childNodes].some(
        (n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== ''
      )
      expect(looseText).toBe(false)
    })
  }

  test('a cross-block selection delete stays TRACKED when refused, not raw', () => {
    const el = build(true)
    const lis = el.parts.doc.querySelectorAll('li')
    const p = el.parts.doc.querySelector('p')!
    // Select from inside the last list item into the paragraph.
    el.selectable.removeBounds()
    const start = document.createElement('span')
    start.className = 'sel-start'
    const end = document.createElement('span')
    end.className = 'sel-end caret'
    lis[lis.length - 1].appendChild(start)
    p.appendChild(end)
    el.selectable.extendSelection()

    const reasons: string[] = []
    el.addEventListener('structural-edit-refused', (evt) => {
      reasons.push((evt as CustomEvent).detail.reason)
      evt.preventDefault()
    })

    el.deleteSelection()
    expect(reasons).toEqual(['merge-blocks-not-mergeable'])
    // The words are representable even though the paragraph break is not, so
    // they are MARKED rather than destroyed. The old override path deleted them
    // raw with nothing in `changes` — and still did not merge.
    expect(el.parts.doc.querySelectorAll('tosi-del').length).toBeGreaterThan(0)
    expect(el.changes.length).toBeGreaterThan(0)
    // Still two blocks: the merge did not happen, which is the refusal.
    expect(el.parts.doc.querySelector('ul')).not.toBeNull()
    expect(el.parts.doc.querySelector('p')).not.toBeNull()
  })

  test('a MERGEABLE pair is unaffected by the contract', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.parts.doc.innerHTML = '<p>Alpha.</p><p>Beta.</p>'
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = true
    el.trackStructuralEdits = true
    const reasons: string[] = []
    el.addEventListener('structural-edit-refused', (evt) =>
      reasons.push((evt as CustomEvent).detail.reason)
    )
    const second = el.parts.doc.querySelectorAll('p')[1]
    caretAt(el, second.firstChild!, 0)
    press(el, 'Backspace')
    expect(reasons).toEqual([])
    expect(el.parts.doc.querySelector('[data-block-insert]')).not.toBeNull()
  })
})

/**
 * B-1 from `reviews/0.6.0-remediation-rereview.md`: with `trackChanges` OFF —
 * the shipped default — a Backspace or Delete across a block boundary deleted a
 * CHARACTER of the neighbouring block and then merged, so `one` + `two` became
 * `ontwo`. Silent content loss, on the default path, with the commonest
 * keystroke in a text editor, covered by no test.
 *
 * The rule was already written one comment above the bug: a gesture that
 * crosses a block boundary deletes a paragraph BREAK, not a character. It had
 * been applied to the refused case and never to the allowed one.
 *
 * Pre-existing rather than a regression — byte-identical before the 0.6.0
 * remediation — which is why it had to be reproduced rather than inferred.
 */
describe('an untracked cross-block gesture deletes the break and nothing else', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const press = (el: TosijsStyledEditor, key: string): void => {
    el.parts.doc.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  const caretAt = (
    el: TosijsStyledEditor,
    node: Node,
    offset: number
  ): void => {
    const range = document.createRange()
    range.setStart(node, offset)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
  }

  const build = (html: string, tracking = false): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.parts.doc.innerHTML = html
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = tracking
    return el
  }

  /** Text with the caret marker's zero-width content removed. */
  const text = (el: TosijsStyledEditor): string =>
    (el.parts.doc.textContent ?? '').replace(/[⠀-⣿⋮]/g, '')

  test('Backspace at the start of a block keeps every character', () => {
    const el = build('<p>one</p><p>two</p>')
    const second = el.parts.doc.querySelectorAll('p')[1]
    caretAt(el, second.firstChild!, 0)
    press(el, 'Backspace')
    expect(text(el)).toBe('onetwo')
    expect(el.parts.doc.querySelectorAll('p').length).toBe(1)
  })

  test('Delete at the end of a block keeps every character', () => {
    const el = build('<p>one</p><p>two</p>')
    const first = el.parts.doc.querySelector('p')!
    caretAt(el, first.firstChild!, 3)
    press(el, 'Delete')
    expect(text(el)).toBe('onetwo')
    expect(el.parts.doc.querySelectorAll('p').length).toBe(1)
  })

  // The same rule for element content: merging paragraphs must not eat the
  // predecessor's trailing image, which is what the non-text branch did.
  test('Backspace does not eat the previous block s trailing image', () => {
    const el = build('<p>one<img src="x.png"></p><p>two</p>')
    const second = el.parts.doc.querySelectorAll('p')[1]
    caretAt(el, second.firstChild!, 0)
    press(el, 'Backspace')
    expect(el.parts.doc.querySelectorAll('img').length).toBe(1)
    expect(text(el)).toBe('onetwo')
  })

  // The control that made the bug obvious: the tracked path was already right
  // on the identical DOM, because it returns before the character deletion.
  test('the tracked path agrees, which is how the asymmetry showed', () => {
    const el = build('<p>one</p><p>two</p>', true)
    const second = el.parts.doc.querySelectorAll('p')[1]
    caretAt(el, second.firstChild!, 0)
    press(el, 'Backspace')
    el.acceptChanges()
    expect(text(el)).toBe('onetwo')
  })

  // And a within-block deletion must still delete a character.
  test('a deletion that does NOT cross a boundary still deletes one character', () => {
    const el = build('<p>one</p><p>two</p>')
    const first = el.parts.doc.querySelector('p')!
    caretAt(el, first.firstChild!, 2)
    press(el, 'Backspace')
    expect(text(el)).toBe('oetwo')
    expect(el.parts.doc.querySelectorAll('p').length).toBe(2)
  })
})

/**
 * M-2 and M-4 from `reviews/0.6.0-remediation-rereview.md`.
 *
 * M-2: rejecting a CHAIN of tracked merges left one stray empty `<p>` per
 * intermediate step, in the document and in `value`. Both resolution sweeps
 * took `c.element.parentElement` and kept it only if its parent was the doc —
 * but a struck intermediate proposal nests the insert mark inside a
 * `<tosi-del>`, so the owning `<p>` was excluded from the sweep and rejecting
 * unwrapped the `<tosi-del>` leaving it empty. The existing chain test asserted
 * text presence, `changes.length === 0` and no `tosi-` in `value`, all three of
 * which an extra `<p></p>` satisfies — so this asserts the document is
 * BYTE-IDENTICAL to where it started.
 *
 * It is also the shape the previous round's CHANGELOG rewrite made contractual:
 * the notes promise a struck intermediate stays in the document and stays
 * resurrectable by rejecting the later merge.
 */
describe('resolving a chain of merges leaves no residue', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const press = (el: TosijsStyledEditor, key: string): void => {
    el.parts.doc.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  const caretAtStartOf = (el: TosijsStyledEditor, match: string): void => {
    const block = [...el.parts.doc.querySelectorAll('p')].find(
      (p) => p.textContent?.replace(/[^A-Za-z.]/g, '') === match
    )!
    const range = document.createRange()
    range.setStart(block.firstChild as Text, 0)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
  }

  const chainOfTwoMerges = (): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.parts.doc.innerHTML = '<p>Alpha.</p><p>Beta.</p><p>Gamma.</p>'
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = true
    el.trackStructuralEdits = true
    caretAtStartOf(el, 'Beta.')
    press(el, 'Backspace')
    caretAtStartOf(el, 'Gamma.')
    press(el, 'Backspace')
    return el
  }

  /**
   * What a CONSUMER gets, not `parts.doc.innerHTML` — the doc element also
   * holds the touch-affordance chrome, which `docHTML` detaches for `value`.
   * Selection markers are stripped because they still leak into `value`, which
   * is a separate known defect.
   */
  const shape = (el: TosijsStyledEditor): string =>
    el.value.replace(/<span class="sel-(start|end)[^"]*"><\/span>/g, '')

  test('the precondition: two merges really do nest a struck proposal', () => {
    const el = chainOfTwoMerges()
    const nested = el.parts.doc.querySelector(
      'tosi-del[data-block-delete] tosi-ins[data-block-insert]'
    )
    expect(nested).not.toBeNull()
  })

  test('rejecting the chain restores the original document exactly', () => {
    const el = chainOfTwoMerges()
    el.rejectChanges()
    expect(el.parts.doc.querySelectorAll('p').length).toBe(3)
    expect(shape(el)).toBe('<p>Alpha.</p><p>Beta.</p><p>Gamma.</p>')
    expect(el.value).not.toContain('<p></p>')
    expect(el.changes.length).toBe(0)
  })

  test('accepting the chain leaves one block and no empty residue', () => {
    const el = chainOfTwoMerges()
    el.acceptChanges()
    expect(el.value).not.toContain('<p></p>')
    expect(el.changes.length).toBe(0)
    expect(el.parts.doc.textContent).toContain('Alpha.Beta.Gamma.')
  })
})

/**
 * M-4: the duplicate-key repair compared the placeholder EXACTLY, so
 * `"Footnote text "` with a trailing space counted as authored text and the
 * real note was deleted instead — inverting the rule the code's own comment
 * states. Mine, from this release's B-1 fix.
 */
describe('the footnote duplicate-key repair keeps authored text', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const repair = (listHtml: string): string[] => {
    const root = document.createElement('div')
    container.appendChild(root)
    root.innerHTML =
      '<p>text<tosi-footnote data-footnote="k1"><a href="#k1">1</a></tosi-footnote></p>' +
      `<ol class="footnotes">${listHtml}</ol>`
    renumberFootnotes(root)
    return [...root.querySelectorAll('li')].map((li) => li.textContent ?? '')
  }

  test('a trailing space on the placeholder does not make it win', () => {
    expect(
      repair(
        '<li data-footnote="k1">Footnote text </li>' +
          '<li data-footnote="k1">The real note</li>'
      )
    ).toEqual(['The real note'])
  })

  test('and the other order, which already worked', () => {
    expect(
      repair(
        '<li data-footnote="k1">The real note</li>' +
          '<li data-footnote="k1">Footnote text</li>'
      )
    ).toEqual(['The real note'])
  })

  test('two placeholders collapse to one', () => {
    expect(
      repair(
        '<li data-footnote="k1">Footnote text</li>' +
          '<li data-footnote="k1">Footnote text</li>'
      )
    ).toEqual(['Footnote text'])
  })
})

/**
 * M-3 from `reviews/0.6.0-dx-review.md`: the attribution stamp was written by
 * hand at five addresses, and they drifted. `changes.ts`'s `mark()` — the
 * `reviseWith` path — omitted `data-session`, so a revision attributed to the
 * editor's own author carried no session, the "is this insertion mine, from
 * THIS session?" predicate could never answer true for it, and typing over your
 * own revision nested a second change inside it instead of un-typing it.
 *
 * This file already records the same shape one release earlier: the 0.5.1
 * attribute-injection fix covered four of five write sites and shipped still
 * exploitable through the fifth. The conclusion then was that a guard belongs
 * at the layer every writer shares. The guard moved; the writers did not.
 *
 * `stampMark` is now the only thing that writes these attributes — asserted
 * here per-path rather than by grepping, because "I grepped and found them all"
 * is exactly what was wrong last time.
 */
describe('every change mark is stamped by one funnel', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const press = (el: TosijsStyledEditor, key: string): void => {
    el.parts.doc.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  const caretIn = (el: TosijsStyledEditor, offset: number): void => {
    const p = el.parts.doc.querySelector('p')!
    const range = document.createRange()
    range.setStart(p.firstChild as Text, offset)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
  }

  const build = (): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.parts.doc.innerHTML = '<p>one two three</p>'
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = true
    el.trackStructuralEdits = true
    return el
  }

  /** The attributes every mark must carry, whichever path produced it. */
  const attribution = (mark: Element): Record<string, string | null> => ({
    change: mark.getAttribute('data-change'),
    author: mark.getAttribute('data-author'),
    name: mark.getAttribute('data-author-name'),
    session: mark.getAttribute('data-session'),
    time: mark.getAttribute('data-time'),
  })

  const complete = (mark: Element, session: string): void => {
    const a = attribution(mark)
    expect(a.change).toBeTruthy()
    expect(a.author).toBe('alex')
    expect(a.name).toBe('Alex')
    expect(a.session).toBe(session)
    expect(a.time).toBeTruthy()
  }

  test('a tracked deletion is fully stamped', () => {
    const el = build()
    caretIn(el, 3)
    press(el, 'Backspace')
    const del = el.parts.doc.querySelector('tosi-del')!
    complete(del, el.sessionId)
  })

  test('a structural merge proposal is fully stamped', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.parts.doc.innerHTML = '<p>Alpha.</p><p>Beta.</p>'
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = true
    el.trackStructuralEdits = true
    const second = el.parts.doc.querySelectorAll('p')[1]
    const range = document.createRange()
    range.setStart(second.firstChild as Text, 0)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
    press(el, 'Backspace')
    const ins = el.parts.doc.querySelector('[data-block-insert]')!
    complete(ins, el.sessionId)
  })

  // THE DRIFT. This is the path that omitted data-session.
  test('a reviseWith mark carries the session too', async () => {
    const el = build()
    await el.reviseWith(async (text) => text.replace('two', 'TWO'))
    const marks = [...el.parts.doc.querySelectorAll('tosi-ins, tosi-del')]
    expect(marks.length).toBeGreaterThan(0)
    for (const mark of marks) complete(mark, el.sessionId)
  })

  test('and so its insertion is recognised as MINE, this session', async () => {
    const el = build()
    await el.reviseWith(async (text) => text.replace('two', 'TWO'))
    const ins = el.parts.doc.querySelector('tosi-ins')!
    // The consequence the missing session caused: the predicate behind
    // "typing at the edge of my own insertion appends to it" is a comparison
    // of data-author + data-session against this editor. With no session it
    // could never match, so the mark was treated as someone else's.
    expect(ins.getAttribute('data-author')).toBe(el.changeAuthor.id)
    expect(ins.getAttribute('data-session')).toBe(el.sessionId)
  })
})

/**
 * Owner's rule (2026-10-06): an empty block merges into the PREVIOUS block
 * whichever key you press, because the gesture's whole effect is that the block
 * the caret was in stops existing — so moving the caret forward makes no sense.
 * The one exception is having no previous block.
 *
 * Forward delete did the opposite: the empty block SURVIVED and the next
 * block's content was pulled into it, so `<p>First</p><p></p><p>Third</p>` +
 * Delete put `Third`'s text inside the empty block with the caret at its start.
 * Backspace was already right, which is what made the pair worth aligning.
 *
 * Deliberately compact: forward delete is a key almost nobody presses outside
 * PC and Unix habits, so this pins the rule and does not enumerate the space.
 */
describe('an empty block merges backwards, whichever key', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const build = (html: string): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.parts.doc.innerHTML = html
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    return el
  }

  const press = (el: TosijsStyledEditor, key: string): void => {
    el.parts.doc.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  const caretIn = (el: TosijsStyledEditor, block: Element): void => {
    el.selectable.removeBounds()
    block.appendChild(el.selectable.createBounds())
  }

  /** `|` marks the caret, so the assertion covers WHERE it ended up. */
  const shape = (el: TosijsStyledEditor): string =>
    el.value
      .replace(/<span class="sel-(start|end)[^"]*"><\/span>/g, '|')
      .replace(/ class=""/g, '')
      .replace(/\|\|/g, '|')

  const blocks = (el: TosijsStyledEditor): Element[] => [
    ...el.parts.doc.querySelectorAll('p,h1'),
  ]

  for (const key of ['Delete', 'Backspace'] as const) {
    test(`${key} removes the empty block and lands at the end of the previous`, () => {
      const el = build('<p>First</p><p></p><p>Third</p>')
      caretIn(el, blocks(el)[1])
      press(el, key)
      expect(shape(el)).toBe('<p>First|</p><p>Third</p>')
    })

    test(`${key} keeps the previous block's TYPE and attributes`, () => {
      const el = build('<h1 id="t">Head</h1><p></p>')
      caretIn(el, blocks(el)[1])
      press(el, key)
      expect(shape(el)).toBe('<h1 id="t">Head|</h1>')
    })
  }

  // THE EXCEPTION. Nothing to merge into, so the ordinary forward behaviour
  // stands rather than the gesture doing nothing.
  test('Delete in an empty FIRST block falls through to forward behaviour', () => {
    const el = build('<p></p><p>Second</p>')
    caretIn(el, blocks(el)[0])
    press(el, 'Delete')
    expect(el.parts.doc.textContent).toContain('Second')
    expect(blocks(el).length).toBe(1)
  })

  test('Backspace in an empty FIRST block leaves the document alone', () => {
    const el = build('<p></p><p>Second</p>')
    caretIn(el, blocks(el)[0])
    press(el, 'Backspace')
    expect(blocks(el).length).toBe(2)
  })

  // And the rule must not swallow an ordinary forward delete.
  test('Delete inside text still deletes one character', () => {
    const el = build('<p>abc</p>')
    const p = blocks(el)[0]
    const range = document.createRange()
    range.setStart(p.firstChild as Text, 1)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
    press(el, 'Delete')
    expect(shape(el)).toBe('<p>a|c</p>')
  })
})

/**
 * M-5 from `reviews/0.6.0-dx-review.md`: no-opping all three delegations in
 * `handleAffordanceDragStart`/`Move`/`End` left the suite at a byte-identical
 * 363 pass / 0 fail. `src/selection.test.ts` proves the `Selectable` methods
 * and never that the component calls them — the same uncrossed seam that let
 * `stickySelection` be write-once.
 *
 * The regression it guards is the originally reported bug returning on the one
 * device where handles ARE how a selection is adjusted, so the mutation being
 * invisible mattered more here than the line count suggests.
 */
describe('the affordance handles delegate to Selectable', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const build = (): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    // Through `value`, NOT `parts.doc.innerHTML`: the affordance elements are
    // children of the doc element, and assigning innerHTML directly destroys
    // them. `docHTML` detaches and re-attaches them for exactly this reason.
    // (Writing it the other way made this whole describe fail with the handles
    // simply absent, which reads like the delegation being gone.)
    el.value = '<p>one two three</p>'
    const p = el.parts.doc.querySelector('p')!
    el.selectable.removeBounds()
    p.appendChild(el.selectable.createBounds())
    return el
  }

  /** happy-dom has no PointerEvent capture; the handler reads only these. */
  const pointer = (type: string, target: Element): Event => {
    const evt = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(evt, 'pointerId', { value: 1 })
    Object.defineProperty(evt, 'clientX', { value: 50 })
    Object.defineProperty(evt, 'clientY', { value: 5 })
    Object.defineProperty(evt, 'currentTarget', { value: target })
    return evt
  }

  const handleFor = (
    el: TosijsStyledEditor,
    which: 'start' | 'end'
  ): Element => {
    const handle = el.parts.doc.querySelector(`.touch-handle-${which}`)!
    // setPointerCapture / releasePointerCapture are not implemented here.
    ;(handle as any).setPointerCapture = (): void => {}
    ;(handle as any).releasePointerCapture = (): void => {}
    return handle
  }

  for (const which of ['start', 'end'] as const) {
    test(`a pointerdown on the ${which} handle sets Selectable's drag anchor`, () => {
      const el = build()
      expect((el.selectable as any).dragAnchor).toBeNull()
      const handle = handleFor(el, which)
      handle.dispatchEvent(pointer('pointerdown', handle))
      // beginBoundDrag's observable effects: an anchor exists, and touchMode is
      // on because a handle only exists as a result of touch.
      expect((el.selectable as any).dragAnchor).not.toBeNull()
      expect(el.selectable.touchMode).toBe(true)
    })
  }

  test('a pointerup clears it, so the next gesture is not sticky to this one', () => {
    const el = build()
    const handle = handleFor(el, 'end')
    handle.dispatchEvent(pointer('pointerdown', handle))
    expect((el.selectable as any).dragAnchor).not.toBeNull()
    handle.dispatchEvent(pointer('pointerup', handle))
    expect((el.selectable as any).dragAnchor).toBeNull()
  })

  /**
   * The platform can take the gesture away — an incoming call, a system edge
   * swipe, a second finger the browser rules a pinch — and only `pointerup`
   * was listened for. The drag entry then survived the gesture, and because
   * every later `handleAffordanceDragEnd` is guarded on `touchDrags.size === 0`
   * before tearing down, `endBoundDrag`, `despanify` and `selectionChanged`
   * stopped running for the rest of the session.
   *
   * `lostpointercapture` is the second route to the same teardown rather than a
   * second teardown, which is the mistake this repo keeps making: one rule,
   * several copies.
   */
  for (const ending of ['pointercancel', 'lostpointercapture'] as const) {
    test(`a ${ending} ends the drag, leaving nothing stale`, () => {
      const el = build()
      const handle = handleFor(el, 'start')
      handle.dispatchEvent(pointer('pointerdown', handle))
      expect((el as any).touchDrags.size).toBe(1)
      expect(el.selectable.draggingBound).toBe('start')

      handle.dispatchEvent(pointer(ending, handle))
      expect((el as any).touchDrags.size).toBe(0)
      expect(el.selectable.draggingBound).toBeNull()
      expect((el.selectable as any).dragAnchor).toBeNull()
    })
  }

  /**
   * `extendTo` already ends in `markRange` via `extendSelection`; the handler
   * then called `markBounds()`, which re-marked the identical range. One
   * pointer move, the O(document) selection sweep twice, on the one device
   * where the handles ARE the gesture.
   *
   * Counted through `onBoundsChanged` because that is what the duplication
   * actually costs downstream — it is the caret repaint and the affordance
   * reposition — and because counting it needs no geometry stub.
   */
  test('one pointermove re-marks the selection once, not twice', () => {
    const el = build()
    const handle = handleFor(el, 'end')
    handle.dispatchEvent(pointer('pointerdown', handle))

    // THE PRECONDITION, and the first version of this test did not have it:
    // `handleAffordanceDragMove` resolves the element under the OFFSET cursor
    // before it touches the selection, happy-dom answers null, so the handler
    // returned before reaching any of this and the assertion below passed
    // whether the duplicate `markBounds()` was there or not. Restoring the bug
    // left the suite byte-identically green — in a test written to catch it.
    ;(el.shadowRoot as any).elementFromPoint = () =>
      el.parts.doc.querySelector('p')

    let fired = 0
    const previous = el.selectable.onBoundsChanged
    el.selectable.onBoundsChanged = () => {
      fired++
      previous?.()
    }
    // There is still no LAYOUT here, so `characterAtPoint` finds nothing and
    // `extendTo` returns early. That is the bail-out path, and it must not
    // re-mark either: nothing `extendTo` does before returning changes the DOM,
    // so a `markBounds()` after it is pure duplicate work.
    handle.dispatchEvent(pointer('pointermove', handle))
    expect(fired).toBe(0)

    el.selectable.onBoundsChanged = previous
  })
})

/**
 * The action lozenge (#3104): condensed by default, expanding to a vertical
 * menu on its chevron.
 *
 * ONE element in two states, which is the structural claim worth guarding. The
 * design it replaces was a 44px round button that BUILT a separate menu — two
 * things to place, two dismissal paths, and two action lists that could
 * disagree. These tests assert the single list and the single element, because
 * a later "just add one more item to the expanded menu" is exactly how that
 * divergence comes back.
 */
describe('the action lozenge', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
    restoreClipboard?.()
    restoreClipboard = null
  })

  const build = (): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.value = '<p>one two three</p>'
    const p = el.parts.doc.querySelector('p')!
    el.selectable.removeBounds()
    p.appendChild(el.selectable.createBounds())
    return el
  }

  const lozengeOf = (el: TosijsStyledEditor): HTMLElement =>
    el.shadowRoot!.querySelector('.touch-lozenge') as HTMLElement

  const chevronOf = (el: TosijsStyledEditor): HTMLElement =>
    el.shadowRoot!.querySelector('.touch-lozenge-chevron') as HTMLElement

  const press = (target: Element): void => {
    target.dispatchEvent(
      new Event('pointerdown', { bubbles: true, cancelable: true })
    )
  }

  /**
   * The first thing a consumer sees, and it was WRONG in 0.7.0 development:
   * every editor painted the Cut/Copy/Paste bar over its own content from the
   * moment it upgraded until the first click or tap.
   *
   * The cause is the shape this repo keeps meeting — one rule, several copies.
   * `.touch-affordances` declares `display: none`; the lozenge lived INSIDE it
   * and was hidden by it, so it never needed its own. Moving it out to the
   * shadow root (so its seven labels stopped joining the document's
   * `textContent`) took the hiding away with the parent. Removing a mechanism
   * means re-deriving what depended on it.
   *
   * This asserts the COMPUTED value, not the inline one: both the show and the
   * hide path set `display` inline, so an inline assertion would pass against
   * the broken code — the bug is precisely the window before either runs.
   */
  test('it is hidden until something selects: nothing shows on a fresh editor', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.value = '<p>Nobody has touched me.</p>'

    const lozenge = lozengeOf(el)
    expect(lozenge).toBeTruthy()
    expect(getComputedStyle(lozenge).display).toBe('none')

    // And the handles, which were right all along — asserted together so the
    // two cannot drift apart again.
    const affordances = el.parts.doc.querySelector(
      '.touch-affordances'
    ) as HTMLElement
    expect(getComputedStyle(affordances).display).toBe('none')
  })

  /**
   * Record what the lozenge sends to the system clipboard — and PUT THE
   * GLOBAL BACK. `bun test` runs every file in one process and
   * `test-setup.ts` copies one `navigator` onto `globalThis`, so a stub left
   * behind is a working fake clipboard for every test that runs after.
   * Nothing reads it today; board #3175 asks for exactly the test it would
   * neuter — one stubbing an ABSENT or rejecting clipboard, which would then
   * pass whatever the code does. `withInternals` in the spelling tests is the
   * local precedent for a scoped stub.
   */
  let restoreClipboard: (() => void) | null = null
  const withClipboard = (): { writes: string[]; reads: number } => {
    const log = { writes: [] as string[], reads: 0 }
    const had = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'clipboard'
    )
    restoreClipboard = () => {
      if (had) Object.defineProperty(globalThis.navigator, 'clipboard', had)
      else delete (globalThis.navigator as { clipboard?: unknown }).clipboard
    }
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: (t: string) => {
          log.writes.push(t)
          return Promise.resolve()
        },
        readText: () => {
          log.reads++
          return Promise.resolve('PASTED')
        },
      },
    })
    return log
  }

  const itemNamed = (el: TosijsStyledEditor, label: string): HTMLElement =>
    [...lozengeOf(el).querySelectorAll('.touch-lozenge-item')].find(
      (i) => i.textContent === label
    ) as HTMLElement

  /** Select the whole of the editor's first paragraph, as a gesture would. */
  const selectParagraph = (el: TosijsStyledEditor): void => {
    const p = el.parts.doc.querySelector('p')!
    el.selectable.removeBounds()
    p.prepend(el.selectable.createBounds())
    const start = p.querySelector('.sel-start')!
    const end = p.querySelector('.sel-end')!
    p.appendChild(end)
    void start
    el.selectable.markBounds()
  }

  /**
   * M‑2 from the 0.7.0 review, and the reason the precondition is declared
   * on the action rather than written inside it: `Cut` carried its own
   * `if (!text) return` and the `Copy` beside it did not. One rule, two
   * copies, one drifted — and this copy destroys state OUTSIDE the editor,
   * which no undo reaches.
   *
   * A bare caret really does reach the lozenge: `build()` leaves a collapsed
   * caret, which is what every tap produces.
   */
  test('a tap on a bare caret does not wipe the system clipboard', () => {
    const el = build()
    const clip = withClipboard()
    expect(el.selectable.findAll('.selected').length).toBe(0)

    itemNamed(el, 'Copy').dispatchEvent(
      new Event('pointerdown', { bubbles: true, cancelable: true })
    )
    itemNamed(el, 'Cut').dispatchEvent(
      new Event('pointerdown', { bubbles: true, cancelable: true })
    )

    expect(clip.writes).toEqual([])
    // And Cut did not delete anything either.
    expect(el.parts.doc.textContent).toContain('one two three')
  })

  /**
   * The regression inside the fix for the test above, caught by the
   * remediation re-review: gating every guarded action on `selectedText()`
   * asks whether there is TEXT, and Delete needs to know whether there is a
   * SELECTION. A selection spanning two empty paragraphs has no text and a
   * perfectly good block merge to perform; it became a silent no-op.
   *
   * `.selected` cannot answer this — it marks leaf-level elements and there
   * are none here — which is exactly why `hasSelection()` measures the
   * bounds markers instead.
   */
  test('Delete acts on a selection that contains no text', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.value = '<p></p><p></p>'
    const ps = el.parts.doc.querySelectorAll('p')
    el.selectable.removeBounds()
    ps[0].appendChild(el.selectable.createBounds())
    ps[1].appendChild(el.parts.doc.querySelector('.sel-end')!)
    el.selectable.markBounds()

    // The precondition that makes this test about what it says: there is a
    // selection, and it carries no `.selected` and no text.
    expect(el.parts.doc.querySelectorAll('.selected').length).toBe(0)
    expect(el.parts.doc.querySelectorAll('p').length).toBe(2)

    itemNamed(el, 'Delete').dispatchEvent(
      new Event('pointerdown', { bubbles: true, cancelable: true })
    )
    expect(el.parts.doc.querySelectorAll('p').length).toBe(1)
  })

  test('with a selection, Cut and Copy still reach the clipboard', () => {
    const el = build()
    selectParagraph(el)
    const clip = withClipboard()

    itemNamed(el, 'Copy').dispatchEvent(
      new Event('pointerdown', { bubbles: true, cancelable: true })
    )
    expect(clip.writes.length).toBe(1)
    expect(clip.writes[0]).toContain('one two three')
  })

  /**
   * M‑1 from the 0.7.0 review. `insertTransfer` is documented as the single
   * shared choke point for everything entering the document from outside;
   * the lozenge's Paste inserted a bare text node beside it. With tracking
   * on that recorded the DELETE half of the gesture and not the INSERT half,
   * so rejecting restored the original text and left the pasted text next to
   * it — a document no gesture produces.
   */
  test('the lozenge’s Paste is tracked like any other paste', async () => {
    const el = build()
    el.trackChanges = true
    selectParagraph(el)
    withClipboard()

    itemNamed(el, 'Paste').dispatchEvent(
      new Event('pointerdown', { bubbles: true, cancelable: true })
    )
    // `readText()` is a promise; let it settle.
    await Promise.resolve()
    await Promise.resolve()

    expect(el.parts.doc.querySelectorAll('tosi-ins').length).toBeGreaterThan(0)
    expect(el.parts.doc.querySelector('tosi-ins')!.textContent).toBe('PASTED')
    // The property that matters: rejecting puts the document back, rather
    // than restoring the original text AND keeping the pasted text.
    el.rejectChanges()
    expect(el.parts.doc.textContent).toContain('one two three')
    expect(el.parts.doc.textContent).not.toContain('PASTED')
  })

  test('condensed: the common actions inline, the rest marked extra', () => {
    const el = build()
    const items = [
      ...lozengeOf(el).querySelectorAll('.touch-lozenge-item'),
    ] as HTMLElement[]
    const inline = items
      .filter((i) => !i.classList.contains('-extra'))
      .map((i) => i.textContent)
    expect(inline).toEqual(['Cut', 'Copy', 'Paste'])
    // The extras exist in the SAME list — it is CSS that hides them, so the
    // two states cannot hold different actions.
    expect(items.length).toBeGreaterThan(inline.length)
  })

  test('the chevron expands it, and expanding again collapses it', () => {
    const el = build()
    const lozenge = lozengeOf(el)
    expect(lozenge.classList.contains('-expanded')).toBe(false)

    press(chevronOf(el))
    expect(lozenge.classList.contains('-expanded')).toBe(true)

    press(chevronOf(el))
    expect(lozenge.classList.contains('-expanded')).toBe(false)
  })

  test('a tap on the document collapses it', () => {
    const el = build()
    press(chevronOf(el))
    expect(lozengeOf(el).classList.contains('-expanded')).toBe(true)

    press(el.parts.doc)
    expect(lozengeOf(el).classList.contains('-expanded')).toBe(false)
  })

  /**
   * The outside-tap listener is registered on expand and removed on collapse,
   * so there is exactly one and it exists only while there is something to
   * dismiss. A leaked listener is invisible — it does no harm until the next
   * expand, when two of them collapse the lozenge the user just opened.
   */
  test('collapsing takes the outside-tap listener with it', () => {
    const el = build()
    press(chevronOf(el))
    expect((el as any).lozengeDismiss).not.toBeNull()
    press(chevronOf(el))
    expect((el as any).lozengeDismiss).toBeNull()
  })

  test('choosing an action collapses it', () => {
    const el = build()
    press(chevronOf(el))
    const bold = [
      ...lozengeOf(el).querySelectorAll('.touch-lozenge-item'),
    ].find((i) => i.textContent === 'Bold')!
    press(bold)
    expect(lozengeOf(el).classList.contains('-expanded')).toBe(false)
  })

  test('a handle drag takes it out of the way and collapses it', () => {
    const el = build()
    press(chevronOf(el))
    expect(lozengeOf(el).classList.contains('-expanded')).toBe(true)

    const handle = el.parts.doc.querySelector('.touch-handle-start')!
    ;(handle as any).setPointerCapture = (): void => {}
    const down = new Event('pointerdown', { bubbles: true, cancelable: true })
    Object.defineProperty(down, 'pointerId', { value: 1 })
    Object.defineProperty(down, 'currentTarget', { value: handle })
    handle.dispatchEvent(down)

    expect(lozengeOf(el).classList.contains('-expanded')).toBe(false)
    expect(lozengeOf(el).classList.contains('-dragging')).toBe(true)
  })
})

/**
 * M-1 from `reviews/0.6.0-dx-review.md`, and the owner's rule: deleting across
 * blocks leaves you with a block of the type at the START of the selection.
 *
 * Block merge was implemented four times and the selection-delete copy was the
 * only one that kept the LAST block. Before 0.6.0 that was unreachable, because
 * the tracked path REFUSED cross-block merges; once both paths merged,
 * `trackChanges` silently decided which element type and which `id` survived.
 *
 * **This describe exists because nothing could see that.** Every drag test in
 * the repo used the single-line geometry stub in `selection.test.ts`, which
 * cannot express two blocks, so no test had ever crossed a block boundary with
 * a real drag — and three attempts to fake a partial multi-block selection by
 * placing markers by hand all deleted more than the selected range, which reads
 * exactly like a product defect. The stub below gives every block its own 20px
 * y band, so `mousedown`/`mousemove`/`mouseup` produce a FAITHFUL selection:
 * `.selected` lands on real leaf content and `first-block`/`last-block` are set
 * by the editor rather than by the test.
 */
describe('a cross-block selection delete keeps the FIRST block', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  /** Per-block y bands, 10px characters. Returns the restore function. */
  const installGeometry = (el: TosijsStyledEditor): (() => void) => {
    const proto = Object.getPrototypeOf(document.createRange())
    const realRect = proto.getBoundingClientRect
    const realRects = proto.getClientRects
    const blocks = (): Element[] =>
      [...el.parts.doc.children].filter(
        (c) => !c.classList.contains('touch-affordances')
      )
    const locate = (
      node: Node,
      offset: number
    ): { b: number; i: number } | null => {
      const bs = blocks()
      for (let b = 0; b < bs.length; b++) {
        if (!bs[b].contains(node) && bs[b] !== node) continue
        let seen = 0
        let found: number | null = null
        const walk = (n: Node): void => {
          if (found !== null) return
          if (n === node) {
            found = seen + offset
            return
          }
          if (n.nodeType === 3) {
            seen += (n as Text).data.length
            return
          }
          for (const c of Array.from(n.childNodes)) walk(c)
        }
        walk(bs[b])
        return { b, i: found ?? 0 }
      }
      return null
    }
    const rect = function (this: Range) {
      const a = locate(this.startContainer, this.startOffset)
      const z = locate(this.endContainer, this.endOffset)
      if (!a) {
        return {
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          width: 0,
          height: 0,
          x: 0,
          y: 0,
        } as DOMRect
      }
      const top = a.b * 20
      const right = (z && z.b === a.b ? Math.max(z.i, a.i + 1) : a.i + 1) * 10
      return {
        left: a.i * 10,
        right,
        top,
        bottom: top + 20,
        width: right - a.i * 10,
        height: 20,
        x: a.i * 10,
        y: top,
      } as DOMRect
    }
    proto.getBoundingClientRect = rect
    proto.getClientRects = function (this: Range) {
      return [rect.call(this)] as unknown as DOMRectList
    }
    return () => {
      proto.getBoundingClientRect = realRect
      proto.getClientRects = realRects
    }
  }

  const clean = (el: TosijsStyledEditor): string =>
    el.value
      .replace(/<span class="sel-[^"]*"><\/span>/g, '|')
      .replace(/<span class="selected"[^>]*>/g, '')
      .replace(/<\/span>/g, '')
      .replace(/ class="(first-block |last-block )*selected-block"/g, '')
      .replace(/ class=""/g, '')
      .replace(/\|\|/g, '|')

  /** Drag mid-first-block to mid-second-block, then Backspace. */
  const dragAcrossAndDelete = (
    html: string,
    tracking: boolean
  ): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.value = html
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = tracking
    el.trackStructuralEdits = tracking
    const restore = installGeometry(el)
    const doc = el.parts.doc
    doc.dispatchEvent(
      new MouseEvent('mousedown', {
        bubbles: true,
        clientX: 35,
        clientY: 10,
        detail: 1,
      })
    )
    doc.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 35, clientY: 30 })
    )
    doc.dispatchEvent(
      new MouseEvent('mouseup', {
        bubbles: true,
        clientX: 35,
        clientY: 30,
        detail: 1,
      })
    )
    doc.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Backspace',
        bubbles: true,
        cancelable: true,
      })
    )
    restore()
    return el
  }

  const HEADING_THEN_PARA = '<h1 id="t">Heading</h1><p class="a">Paragraph</p>'

  // THE PRECONDITION. Everything below is about what a cross-block drag does,
  // so a harness that does not produce one would make the lot of them vacuous.
  test('the harness really does select across two blocks', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.value = HEADING_THEN_PARA
    const restore = installGeometry(el)
    const doc = el.parts.doc
    doc.dispatchEvent(
      new MouseEvent('mousedown', {
        bubbles: true,
        clientX: 35,
        clientY: 10,
        detail: 1,
      })
    )
    doc.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: 35, clientY: 30 })
    )
    doc.dispatchEvent(
      new MouseEvent('mouseup', {
        bubbles: true,
        clientX: 35,
        clientY: 30,
        detail: 1,
      })
    )
    const marked = [...doc.querySelectorAll('.selected-block')].map(
      (b) => b.tagName
    )
    restore()
    expect(marked).toEqual(['H1', 'P'])
    // and the editor, not the test, decided the ends
    expect(doc.querySelector('.first-block')!.tagName).toBe('H1')
    expect(doc.querySelector('.last-block')!.tagName).toBe('P')
  })

  test('untracked: the heading survives, with its id', () => {
    const el = dragAcrossAndDelete(HEADING_THEN_PARA, false)
    expect(clean(el)).toBe('<h1 id="t">Head|graph</h1>')
  })

  test('tracked and accepted: the same block survives', () => {
    const el = dragAcrossAndDelete(HEADING_THEN_PARA, true)
    el.acceptChanges()
    expect(clean(el)).toBe('<h1 id="t">Head|graph</h1>')
  })

  // The point of the whole finding: a flag about REVIEW must not decide
  // document structure.
  test('tracking on and off agree about the surviving element', () => {
    const untracked = clean(dragAcrossAndDelete(HEADING_THEN_PARA, false))
    const tracked = dragAcrossAndDelete(HEADING_THEN_PARA, true)
    tracked.acceptChanges()
    expect(clean(tracked)).toBe(untracked)
  })

  // The branch this replaced inserted before an anchor in the LAST block, which
  // reversed the first block's children: `A <b>BB</b> C<i>DD</i>` + `tail`
  // merged to `<i>DD</i> C<b>BB</b>A tail`. `mergeBlocksRaw` appends in order,
  // so there is no anchor for that to come back through.
  test('inline children keep their order', () => {
    const el = dragAcrossAndDelete(
      '<p>A <b>BB</b> C<i>DD</i></p><p>tail</p>',
      false
    )
    expect(clean(el)).toBe('<p>A <b>BB</b>|</p>')
  })
})

/**
 * WHAT 0.6.0 ACTUALLY SHIPS: with `trackChanges` on and `trackStructuralEdits`
 * off — the default — a cross-block merge is REFUSED, as in 0.5.x.
 *
 * The feature is gated rather than deleted because its representation is sound
 * and only resolution is wrong: `trackStructuralEdit` asks `trackDeletion` to
 * strike each outgoing block, `trackDeletion` declines any block with nothing
 * to mark, and nothing reconciles the decline — so accepting left that block
 * standing and anchored the replacement after it. A flag about REVIEW deciding
 * document structure is the class this release spent five correctness rounds
 * eliminating, so it waits for 0.7.0 (board #3107).
 *
 * These tests are the ones that matter for the release: they assert the
 * DEFAULT. The structural-tracking describes above all set the flag, which is
 * exactly why the default needed its own coverage — 25 fixtures turned the
 * feature on and nothing exercised it off.
 */
describe('with the default flags, a cross-block merge is refused', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const press = (el: TosijsStyledEditor, key: string): void => {
    el.parts.doc.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  const build = (html: string): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.value = html
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = true
    // trackStructuralEdits deliberately NOT set — this is the shipped default.
    return el
  }

  const shape = (el: TosijsStyledEditor): string =>
    el.value
      .replace(/<span class="sel-[^"]*"><\/span>/g, '|')
      .replace(/ class=""/g, '')
      .replace(/\|\|/g, '|')

  const caretAtStartOfSecond = (el: TosijsStyledEditor): void => {
    const second = el.parts.doc.querySelectorAll('p')[1]
    const range = document.createRange()
    range.setStart(second.firstChild as Text, 0)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
  }

  test('the flag is off by default', () => {
    const el = build('<p>First</p><p>Second</p>')
    expect(el.trackStructuralEdits).toBe(false)
  })

  test('Backspace across a block boundary refuses and changes nothing', () => {
    const el = build('<p>First</p><p>Second</p>')
    const reasons: string[] = []
    el.addEventListener('structural-edit-refused', (evt) =>
      reasons.push((evt as CustomEvent).detail.reason)
    )
    caretAtStartOfSecond(el)
    const before = shape(el)
    press(el, 'Backspace')
    // 0.5.x's reason string, so an existing host handler keeps working.
    expect(reasons).toEqual(['merge-blocks-backward'])
    expect(shape(el)).toBe(before)
    expect(el.changes.length).toBe(0)
  })

  test('Delete at the end of a block refuses with the forward reason', () => {
    const el = build('<p>First</p><p>Second</p>')
    const reasons: string[] = []
    el.addEventListener('structural-edit-refused', (evt) =>
      reasons.push((evt as CustomEvent).detail.reason)
    )
    const first = el.parts.doc.querySelector('p')!
    const range = document.createRange()
    range.setStart(first.firstChild as Text, 5)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
    const before = shape(el)
    press(el, 'Delete')
    expect(reasons).toEqual(['merge-blocks-forward'])
    expect(shape(el)).toBe(before)
    expect(el.changes.length).toBe(0)
  })

  // The case that produced the blocker: an empty block has nothing to strike.
  test('an empty block refuses too, rather than resolving wrongly', () => {
    const el = build('<p>First</p><p></p><p>Third</p>')
    const reasons: string[] = []
    el.addEventListener('structural-edit-refused', (evt) =>
      reasons.push((evt as CustomEvent).detail.reason)
    )
    const empty = el.parts.doc.querySelectorAll('p')[1]
    el.selectable.removeBounds()
    empty.appendChild(el.selectable.createBounds())
    press(el, 'Delete')
    expect(reasons.length).toBe(1)
    // Three blocks still, and no change recorded: nothing to resolve wrongly.
    expect(el.parts.doc.querySelectorAll('p').length).toBe(3)
    expect(el.changes.length).toBe(0)
  })

  test('the refusal is not overridable, as with merge-blocks-not-mergeable', () => {
    const el = build('<p>First</p><p>Second</p>')
    el.addEventListener('structural-edit-refused', (evt) =>
      evt.preventDefault()
    )
    caretAtStartOfSecond(el)
    const before = shape(el)
    press(el, 'Backspace')
    expect(shape(el)).toBe(before)
    expect(el.changes.length).toBe(0)
  })

  // Untracked is untouched by any of this — the gate is about recording, and
  // 0.6.0's other block fixes all live on the untracked path.
  test('with tracking OFF the merge still happens, break only', () => {
    const el = build('<p>First</p><p>Second</p>')
    el.trackChanges = false
    caretAtStartOfSecond(el)
    press(el, 'Backspace')
    expect(shape(el)).toBe('<p>First|Second</p>')
  })

  test('an inline deletion inside one block is still tracked normally', () => {
    const el = build('<p>First</p><p>Second</p>')
    const second = el.parts.doc.querySelectorAll('p')[1]
    const range = document.createRange()
    range.setStart(second.firstChild as Text, 3)
    range.collapse(true)
    el.selectable.removeBounds()
    range.insertNode(el.selectable.createBounds())
    press(el, 'Backspace')
    expect(el.parts.doc.querySelector('tosi-del')).not.toBeNull()
    expect(el.changes.length).toBe(1)
  })
})

/**
 * #3107: **accepting a tracked structural edit must produce the document the
 * untracked gesture produces.** That is the whole contract, and stating it as a
 * property rather than as a list of shapes is deliberate — the five correctness
 * blockers 0.6.0 spent on this feature were every one of them a case nobody had
 * enumerated.
 *
 * The flag `trackStructuralEdits` was OFF in 0.6.0 because of one family of
 * counter-examples: a block with **nothing to strike**. `trackStructuralEdit`
 * calls `removeBounds()` and only then `trackDeletion(blocksOut, id)`, so a
 * block that `blockIsEmpty()` admitted — it skips the bounds markers — has no
 * children left by then, and `trackDeletion` silently declined to mark it. The
 * block was therefore never proposed for removal and survived `acceptChanges()`.
 *
 * THE GAP THAT LET IT SHIP: 25 fixtures in this file set `trackChanges = true`,
 * and every one of them now also sets `trackStructuralEdits = true` — so until
 * this describe existed, nothing exercised the feature's own RESOLUTION against
 * a block with nothing to strike. `bun run falsify` reported the empty-block
 * guarantee GUARDED while tracked mode went entirely unexercised: green,
 * right-looking and partial, in the lane built to catch exactly that.
 */
describe('accepting a tracked merge matches the untracked result', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const build = (html: string, tracked: boolean): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.parts.doc.innerHTML = html
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = tracked
    el.trackStructuralEdits = tracked
    return el
  }

  const press = (el: TosijsStyledEditor, key: string): void => {
    el.parts.doc.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  const caretIn = (el: TosijsStyledEditor, index: number): void => {
    const block = [...el.parts.doc.querySelectorAll('p,h1,div')][index]
    el.selectable.removeBounds()
    block.appendChild(el.selectable.createBounds())
  }

  /** `|` marks the caret, so the comparison covers WHERE it ended up. */
  const shape = (el: TosijsStyledEditor): string =>
    el.value
      .replace(/<span class="sel-(start|end)[^"]*"><\/span>/g, '|')
      .replace(/ class=""/g, '')
      .replace(/\|\|/g, '|')

  /**
   * Every fixture is a (document, caret, key) triple that MERGES BLOCKS. The
   * first is #3107's own reproduction; the rest are the cases the task lists as
   * required before the flag could flip.
   */
  const FIXTURES: Array<{
    name: string
    html: string
    caret: number
    key: string
    /** Only where the two modes differ FOR A REASON, with that reason stated. */
    expectTracked?: string
  }> = [
    {
      name: 'an EMPTY block, the 0.6.0 blocker',
      html: '<p>First</p><p></p><p>Third</p>',
      caret: 1,
      key: 'Delete',
    },
    {
      name: 'an empty block, Backspace',
      html: '<p>First</p><p></p><p>Third</p>',
      caret: 1,
      key: 'Backspace',
    },
    {
      name: 'an INLINE-WRAPPER-ONLY block — empty of text, not of nodes',
      html: '<p>First</p><p><b></b></p><p>Third</p>',
      caret: 1,
      key: 'Delete',
      // THE ONE FIXTURE WHERE THE TWO MODES LEGITIMATELY DISAGREE, and the
      // tracked answer is the better one. Untracked, `mergeBlocksRaw` moves the
      // bounds markers along as the block's last children, so the caret lands
      // AFTER the empty `<b>`; tracked, `trackStructuralEdit` puts it at the
      // JOIN, which is where the next keystroke belongs. Both render
      // identically — the wrapper is invisible — so this is recorded as an
      // exception rather than used to weaken the property for every fixture.
      expectTracked: '<p>First|<b></b></p><p>Third</p>',
    },
    {
      name: 'the plain cross-block path, which already agreed — pin it',
      html: '<p>First</p><p>Second</p>',
      caret: 1,
      key: 'Backspace',
    },
    {
      name: 'the previous block’s TYPE and attributes survive',
      html: '<h1 id="t">Head</h1><p></p>',
      caret: 1,
      key: 'Delete',
    },
    {
      name: 'an empty block between two headings',
      html: '<h1>A</h1><p></p><h1>B</h1>',
      caret: 1,
      key: 'Backspace',
    },
  ]

  for (const { name, html, caret, key, expectTracked } of FIXTURES) {
    test(`${name}`, () => {
      const plain = build(html, false)
      caretIn(plain, caret)
      press(plain, key)
      const expected = expectTracked ?? shape(plain)
      // Even where the caret differs, the TEXT must not: an exception about
      // where the caret sits is not licence to lose or duplicate content.
      const expectedText = (plain.parts.doc.textContent ?? '').replace(
        /\s/g,
        ''
      )

      const tracked = build(html, true)
      caretIn(tracked, caret)
      press(tracked, key)
      // THE PRECONDITION: tracking must actually have recorded something, or
      // this compares two untracked runs and passes vacuously. That is how the
      // 0.6.0 falsify entry for this very guarantee came out GUARDED.
      expect(tracked.changes.length).toBeGreaterThan(0)

      tracked.acceptChanges()
      expect(shape(tracked)).toBe(expected)
      expect((tracked.parts.doc.textContent ?? '').replace(/\s/g, '')).toBe(
        expectedText
      )
    })

    test(`${name} — rejecting restores the original`, () => {
      const el = build(html, true)
      caretIn(el, caret)
      press(el, key)
      el.rejectChanges()
      // Structure and text back as they were; the caret is wherever the
      // rejection left it, which `rescueCaretFrom` owns and #3086 tracks.
      expect(shape(el).replace(/\|/g, '')).toBe(html)
    })
  }

  /**
   * A block whose contents another author has ALREADY struck still has to leave
   * the document when this merge is accepted. `trackDeletion` declined that one
   * too (`isFullyStruck`), which is right for an inline deletion — re-striking
   * struck text is noise — and wrong for a block-level strike, because the
   * BLOCK has not been proposed for removal, only its contents.
   */
  test('a block already struck by another author still leaves on accept', () => {
    const el = build(
      '<p>First</p><p><tosi-del data-change="other" data-author="sam" data-session="s1">gone</tosi-del></p><p>Third</p>',
      true
    )
    caretIn(el, 1)
    press(el, 'Delete')
    // Accept only OUR gesture; the other author's deletion stays pending.
    // `TrackedChange.author` is the id STRING, not a `ChangeAuthor` — the
    // asymmetry with `editor.changeAuthor` is easy to write the wrong way.
    const mine = el.changes.find((c) => c.author === 'alex')!
    expect(mine).toBeDefined()
    el.acceptChanges(mine.id)
    // The struck block is gone; the other author's own pending deletion went
    // with the block it was inside, which is what accepting a block-level
    // strike MEANS — their mark was about content, ours is about the block.
    expect([...el.parts.doc.querySelectorAll('p')].length).toBe(2)
    expect(el.parts.doc.textContent).toContain('First')
    expect(el.parts.doc.textContent).toContain('Third')
  })

  /**
   * A CHAIN whose second step has nothing to strike.
   *
   * Chains in general are already covered twice — `a chain of merges never
   * orphans a change or loses text` and the `resolving a chain of merges leaves
   * no residue` describe — so this adds only the interaction those two cannot
   * see: `trackStructuralEdit` is shared by both keystroke paths, the selection
   * delete, the paste restamp and merge chains, and the empty `<tosi-del>` is
   * new to all of them.
   *
   * Driven by WHERE THE EDITOR LEFT THE CARET rather than by block index: after
   * a tracked merge the proposal is block 0 and the struck originals follow, so
   * "the caret in block 1" means different things in the two modes, and a test
   * that re-seeds by index compares two different gestures. (The first version
   * of this test did exactly that and reported 3 blocks against 1.)
   */
  test('a chain whose second step has nothing to strike still collapses', () => {
    const el = build('<p>One</p><p></p><p></p>', true)
    caretIn(el, 1)
    press(el, 'Backspace')
    expect(el.changes.length).toBeGreaterThan(0)
    // Second gesture from the caret the first one left, which is the join
    // inside the proposal — the real sequence a user produces.
    const last = [...el.parts.doc.querySelectorAll('p')].pop()!
    el.selectable.removeBounds()
    last.appendChild(el.selectable.createBounds())
    press(el, 'Backspace')

    el.acceptChanges()
    // Both empties proposed for removal and both gone; "One" survives once.
    expect((el.parts.doc.textContent ?? '').replace(/\s/g, '')).toBe('One')
    expect(el.parts.doc.querySelectorAll('[data-block-delete]').length).toBe(0)
  })

  /**
   * The proposal belongs where the block at the START of the selection was —
   * the owner's rule for every block gesture. It used to be inserted after the
   * LAST outgoing block, which is equivalent once every original leaves, and
   * silently wrong the moment one of them does not. Asserting the position in
   * the PENDING document pins it independently of resolution.
   */
  test('the proposal is anchored at the FIRST outgoing block', () => {
    const el = build('<p>First</p><p></p><p>Third</p>', true)
    caretIn(el, 1)
    press(el, 'Delete')
    const blocks = [...el.parts.doc.querySelectorAll('p')]
    const proposal = el.parts.doc.querySelector('[data-block-insert]')!
    expect(blocks.indexOf(el.block(proposal) as Element)).toBe(0)
  })
})

/**
 * NO GESTURE MAY REACH THE EDITOR'S OWN CHROME.
 *
 * Found in shipped 0.6.0 while fixing #3107, reachable with no configuration
 * and with tracking OFF: one forward Delete at the end of the last block put
 * the touch affordance handles inside the paragraph and into `editor.value`.
 *
 *   el.value = '<p>hello</p>'; caret at the end; press Delete
 *   → <p>hello<div class="touch-affordance touch-handle-start …"></div>…</p>
 *
 * `docHTML` detaches the affordance CONTAINER, which is why `value` is normally
 * clean — but handles moved OUT of the container are no longer covered by that,
 * so they reached the form value, the undo stack and whatever the host persists.
 *
 * The cause is one rule with a missing copy, which is this subsystem's whole
 * history: the affordance container is a SIBLING of every block, `siblingBlock`
 * exists precisely because a naive sibling walk finds UI furniture, and
 * `Selectable`'s mouse and touch handlers both refuse `.not-selectable` — and
 * `deletableFilter`, the fourth site, did not. The leaf walk then stepped out of
 * the paragraph into the container, `block()` answered the container,
 * `crossesBlocks` was true, and the merge paths did what they were told.
 *
 * That makes it #3091's root cause in its sharpest form: the two block paths
 * pass `this.parts.doc` as the scope and have to REMEMBER what crossing a
 * boundary means, while the four container-scoped callers cannot get it wrong.
 */
describe('no gesture reaches the editor’s own chrome', () => {
  let container: HTMLElement

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    container.remove()
  })

  const atEndOfLast = (tracked: boolean): TosijsStyledEditor => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.value = '<p>hello</p>'
    el.changeAuthor = { id: 'alex', name: 'Alex' }
    el.trackChanges = tracked
    el.trackStructuralEdits = tracked
    const p = el.parts.doc.querySelector('p')!
    el.selectable.removeBounds()
    p.appendChild(el.selectable.createBounds())
    return el
  }

  const press = (el: TosijsStyledEditor, key: string): void => {
    el.parts.doc.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    )
  }

  for (const tracked of [false, true]) {
    test(`Delete at the end of the last block, tracking ${
      tracked ? 'on' : 'off'
    }`, () => {
      const el = atEndOfLast(tracked)
      const chromeBefore = el.parts.doc.querySelectorAll(
        '.touch-affordances .touch-affordance'
      ).length
      press(el, 'Delete')

      // THE SYMPTOM, asserted directly. The pre-existing property test
      // ("nothing leaves the document untracked") caught this sideways, via
      // textContent shrinking, which is why it read as a tracking defect.
      expect(el.value).not.toContain('touch-affordance')
      expect(el.value).not.toContain('touch-icon')
      // And structurally: the handles are still the container's children.
      expect(el.parts.doc.querySelectorAll('p .touch-affordance').length).toBe(
        0
      )
      // Counted rather than hard-coded: how many affordances there are is a
      // design question that changes between releases — 0.6.x has three, 0.7.0
      // has two since the lozenge moved out of the container — while "the
      // gesture moved none of them" is the claim. Found while backporting this
      // describe to the 0.6.1 branch, where the literal 2 failed for a reason
      // that had nothing to do with the defect.
      expect(
        el.parts.doc.querySelectorAll('.touch-affordances .touch-affordance')
          .length
      ).toBe(chromeBefore)
      expect(chromeBefore).toBeGreaterThan(0)
      // The gesture itself is a no-op — there is nothing forward of the caret
      // that the user can see, let alone delete.
      expect(el.parts.doc.querySelector('p')!.textContent).toContain('hello')
    })
  }

  /**
   * ARROW NAVIGATION IS THE SECOND LIVE INSTANCE, and it is worse in kind.
   *
   * `arrowLeft`/`arrowRight` walk `this.parts.doc` with the same
   * `deletableFilter`, so before the fix a Right-arrow at the end of the last
   * block parked the caret INSIDE `.touch-affordances` — which is word for word
   * what `siblingBlock`'s own doc comment says happened to `rescueCaretFrom`:
   * "`insertionPoint()` still answers non-null and the next keystroke builds
   * text into chrome". Reproduced on 0.6.0's code: caret inside chrome, true.
   *
   * Fixing the shared FILTER rather than the two deletion call sites is what
   * covered this for free. It was found by the audit the blocker rule asks for —
   * grep for the rule, not the symptom — AFTER the fix, which is why 0.6.1's
   * changelog describes only the Delete symptom.
   */
  for (const key of ['ArrowRight', 'ArrowLeft'] as const) {
    test(`${key} never parks the caret in the affordance container`, () => {
      const el = atEndOfLast(false)
      el.parts.doc.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      )
      for (const marker of ['.sel-start', '.sel-end']) {
        const el2 = el.parts.doc.querySelector(marker)
        expect(el2?.closest('.touch-affordances') ?? null).toBeNull()
      }
      // And the caret is somewhere a keystroke can build text: a real block,
      // not the container and not the doc element itself.
      const end = el.parts.doc.querySelector('.sel-end')!
      expect(el.block(end)?.tagName).toBe('P')
    })
  }

  // The same walk, backwards, out of the FIRST block. There is no chrome before
  // the first block today, so this pins that the filter is not direction-blind
  // rather than reproducing a second bug.
  test('Backspace at the start of the first block leaves the chrome alone', () => {
    const el = atEndOfLast(false)
    const p = el.parts.doc.querySelector('p')!
    el.selectable.removeBounds()
    p.insertBefore(el.selectable.createBounds(), p.firstChild)
    press(el, 'Backspace')
    expect(el.value).not.toContain('touch-affordance')
  })

  /**
   * A `.not-selectable` widget in the USER'S content, not ours — the shipped
   * `annotate` command builds these. A deletion must step over it rather than
   * into it, for the same reason and with no special case for our own chrome.
   */
  test('a .not-selectable widget in content is stepped over, not consumed', () => {
    const el = tosijsStyledEditor() as TosijsStyledEditor
    container.appendChild(el)
    el.value = '<p>one</p><p><span class="not-selectable">note</span></p>'
    const first = el.parts.doc.querySelector('p')!
    el.selectable.removeBounds()
    first.appendChild(el.selectable.createBounds())
    press(el, 'Delete')
    // The widget is intact and still inside its own block: the gesture did not
    // reach into it and did not merge the blocks through it.
    const widget = el.parts.doc.querySelector('.not-selectable')!
    expect(widget.textContent).toBe('note')
    expect(el.block(widget)).not.toBe(first)
  })
})
