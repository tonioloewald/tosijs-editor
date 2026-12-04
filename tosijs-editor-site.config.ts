import { defineSiteConfig } from 'tosijs-ui/site'
import { $ } from 'bun'
import { readFileSync } from 'fs'

/**
 * The one build/dev entry's config. `bin/site.ts` wraps `buildSite`/`devServer`
 * from tosijs-ui's doc system; there is no other build script.
 */
export default defineSiteConfig({
  name: 'tosijs-styled-editor',
  // static/ is copied to the web root, so these resolve at the served root
  favicon: '/tosijs-editor.svg',
  logo: '/tosijs-editor.svg',
  ogImage: '/tosijs-editor.svg',
  // Pen-ink blue; the doc system derives most of its palette from this
  theme: { accent: '#27488c' },

  // Sizing for every live example, in ONE place rather than per doc page.
  // The editor FILLS its preview rather than taking a fixed height: tosi-example
  // is `height: var(--tosi-example-height)` and becomes 100vh when maximized, so
  // a fixed height both overflows the normal case (the EXAMPLE scrolls instead of
  // the document) and ignores the space when maximized.
  headExtra: [
    '<style>',
    'tosijs-styled-editor {',
    '  --editor-surface: var(--tosi-bg, Canvas);',
    '  --editor-text: var(--tosi-text, CanvasText);',
    '  height: 100%;',
    '  border: 1px solid var(--editor-edge);',
    '  border-radius: 6px;',
    '  overflow: hidden;',
    '}',
    '.preview.preview { padding: 0 }',
    '</style>',
  ].join(''),
  // The doc system serves this at /localized-strings.txt and inits localization,
  // so the live examples can switch language. Adopters add a column.
  localizedStrings: readFileSync('localized-strings.tsv', 'utf8'),
  description:
    'Rich text editor web component — no contentEditable, no execCommand, no browser selection APIs',
  baseUrl: 'https://editor.tosijs.net',
  host: 'github-pages',
  // Custom domain: the build writes docs/CNAME, and Pages serves from the root
  // (so basePath stays '/'). Metadata URLs are baseUrl + path, and every
  // functional URL is emitted relative to its page, so nothing else changes.
  domain: 'editor.tosijs.net',

  // Docs are extracted from /*# … */ comments in src, plus the README
  docPaths: ['src', 'README.md'],
  outputDir: 'docs',

  // Registers <tosijs-styled-editor> so live examples in the docs actually run
  bundleEntry: 'demo/index.ts',
  /*
  Make the doc system's warnings FAIL the build.

  CLAUDE.md's first doc-system trap is that `bundleEntry` REPLACES tosijs-ui's
  `iife.js` rather than extending it, so a bundle that forgets to register
  `<tosi-doc-system>` or `<tosi-example>` leaves every page as inert
  prerendered markup — no header, no menu, no live examples, and no error. That
  is the exact class `strict` turns into a failed build, along with live
  `tjs`/`ts` examples silently falling back to a CDN copy at tosijs-ui's pinned
  version instead of ours, and the page-metadata warnings.

  It also makes the DUPLICATE CODEMIRROR check fatal, which `buildSite` only
  does under `bundleEntry && strict`: two copies of `@codemirror/state` or
  `/view` blank every `<tosi-code>` because extensions are matched by identity,
  and nothing else says so. That install has happened twice here, once per
  tosijs-ui upgrade, each time caught by reading a warning in a build that
  exited 0 — which is not a gate, it is a habit.

  Each of these warns rather than failing by default because each is a
  legitimate thing to do deliberately. This project never does any of them
  deliberately, which is the documented condition for setting this.

  VERIFIED, not assumed: with `tosiDocSystem` removed from `demo/index.ts` the
  build now exits 1 ("This fails the build because the site config sets
  `strict: true`") and restores the previous `docs/`, where before it warned and
  shipped. Removing only the `liveExample` import proves nothing, by the way —
  the bundle comes out byte-identical, because `doc-system` imports
  `live-example` itself.

  The cost: the page-metadata warnings are fatal too, so a new page without a
  title or a 70–155 character description stops the build until it has one.
  That is why README.md and src/docs/right-to-left.md now carry explicit
  `description` metadata instead of letting it be derived from a first
  paragraph.
  */
  strict: true,
  checkExamples: {
    contextKeys: ['tosijs', 'tosijs-ui', 'tosijs-styled-editor'],
  },

  // Historic port for this project (see practices/development.md)
  port: 8789,

  // Remote access to THIS dev server over an SSH reverse tunnel. The ssh target
  // deliberately is NOT here — it comes from PREVIEW_HOST — so a committed
  // config can never redirect at someone else's box. Viewing requires a session
  // by default; this is an edit host, not an audience's.
  preview: {
    tunnel: {
      localPort: 8790,
      // The EDIT host, per the convention: <project>.dev is a shareable read-only
      // static snapshot, <project>.edit.dev is a live workspace that always
      // requires a session. This is a tunnel to a running dev server, so it is
      // the second. Without a url here `tosijs-tunnel --link` falls back to
      // printing a localhost address, which is useless to a remote reviewer —
      // filed upstream as tosijs-ui virta #2876, along with the subdomain it
      // could have inferred instead of being told.
      url: 'https://editor.edit.dev.tosijs.net',
    },
  },

  // Localhost-gated agent channel for real-browser inspection
  haltijaDev: true,

  projectLinks: {
    github: 'https://github.com/tonioloewald/tosijs-editor',
  },

  /** Stamp the version file from package.json before anything reads it */
  async prebuild() {
    const pkg = await Bun.file('package.json').json()
    await Bun.write(
      'src/version.ts',
      `export const version = '${pkg.version}'\n`
    )
  },

  /**
   * Emit the published package: types plus the ESM (peers external) and IIFE
   * (fully bundled) builds. Bundling runs in a CHILD PROCESS — Bun's bundler
   * never returns its native arena, so calling Bun.build() from the long-lived
   * dev server leaks tens of MB per rebuild (oven-sh/bun#34053).
   */
  async libraryBuild({ dist }) {
    try {
      // NOT --incremental. It writes dist/tsconfig.tsbuildinfo, and an incremental
      // build into a wiped dist/ then emits NOTHING the second time (measured in
      // tosijs-ui: 883 files gone). The OIDC publish workflow requires the build to
      // reproduce, so a build that can silently emit nothing is disqualifying.
      await $`bun tsc --declaration --emitDeclarationOnly --outDir ${dist}`.quiet()
    } catch {
      // tsc emits declarations even when it reports errors
    }
    // Move ALL the declarations up, not just index.d.ts: it re-exports its
    // siblings (`export * from './dom-utils'` and so on), so moving one and
    // deleting the rest publishes a types entry pointing at files that are not
    // in the package.
    await $`cp -R ${dist}/src/. ${dist}/ || true`.quiet()
    await $`rm -rf ${dist}/src ${dist}/demo ${dist}/bin ${dist}/tosijs-editor-site.config.d.ts || true`.quiet()
    // module.js is consumed by a bundler, which will minify it — shipping it
    // readable costs consumers nothing at runtime and is the only debuggable
    // copy, since sourcemaps are deliberately not published (they embed
    // dependency source that has tripped GitHub push protection).
    // tosijs-kilpi is external here too: it is a real `dependencies` entry, so
    // npm installs it for the consumer. Bundling it into module.js as well
    // would ship two copies of a security primitive to anyone who also depends
    // on it directly — the duplication this extraction existed to remove.
    // The IIFE below bundles it, because that build assumes no installs.
    await $`bun build ./src/index.ts --outfile ${dist}/module.js --target browser --format esm --external tosijs --external tosijs-ui --external tosijs-kilpi`.quiet()
    // index.js is the drop-in <script> build, loaded as-is, so it IS minified:
    // 284.4kB -> 77.1kB gzipped at 0.5.0. `bun build` does not minify unless asked.
    await $`bun build ./src/index.ts --outfile ${dist}/index.js --target browser --format iife --minify`.quiet()
  },
})
