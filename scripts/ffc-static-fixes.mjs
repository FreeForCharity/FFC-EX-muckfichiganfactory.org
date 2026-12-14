#!/usr/bin/env node
/**
 * Post-build fixes for the static copy of muckfichiganfactory.org.
 *
 * Runs after `next build` and ffc-wrap-policy-pages.mjs, over out/.
 *
 * 1. Page-relative URLs. The clone carries root-absolute paths
 *    (`srcset="/_ffc-assets/..."`, footer `href="/privacy-policy/"`,
 *    `url(/fonts.gstatic.com/...)` in the font CSS) and some relative paths
 *    with one `../` too many (the Google Fonts stylesheet). Both work at a
 *    domain root and both 404 on the GitHub Pages preview, which lives under
 *    /FFC-EX-muckfichiganfactory.org/. Rewriting them page-relative makes the
 *    same files work on both hosts. Inline <script> bodies are not touched.
 * 2. Head links to WordPress endpoints that no longer exist (wp-json,
 *    xmlrpc, feeds) are removed.
 * 3. The footer "Subscribe Newsletter" box was a WordPress SEARCH form with an
 *    "Email address" placeholder: on the live site it searches for the email,
 *    so it never subscribed anyone. It now opens an email to the charity.
 *    Other WordPress search boxes cannot search a static site and send the
 *    query to a Google site: search instead.
 * 4. 404.html is rebuilt from the home page in the site's own design (the
 *    template's not-found page showed FFC "Awaiting information" placeholders
 *    and loaded the template GTM container). A <base> written by script makes
 *    its relative links work at any depth on either host.
 *
 *   node scripts/ffc-static-fixes.mjs [outDir]       (default: out)
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'

const CHARITY_EMAIL = 'muckfichiganfactory@gmail.com'
const SITE_HOST = 'muckfichiganfactory.org'

const outDir = resolve(process.argv[2] || 'out')

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, acc)
    else acc.push(p)
  }
  return acc
}

/** Resolve `target` against the site root, clamping `..` at the root like a browser does. */
function normalizeFromRoot(pageDir, target) {
  const base = target.startsWith('/') ? [] : pageDir.split('/').filter(Boolean)
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') base.pop()
    else base.push(seg)
  }
  return '/' + base.join('/')
}

const SKIP = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\?|$)/i

/** Rewrite one URL value page-relative. Returns the input when it needs nothing. */
export function relativizeUrl(pageDir, value) {
  const raw = value.trim()
  if (SKIP.test(raw) || raw.startsWith('{') || raw.includes('${')) return value
  const m = /^([^?#]*)(.*)$/.exec(raw)
  let pathPart = m[1]
  const suffix = m[2]
  if (!pathPart.startsWith('/') && !pathPart.startsWith('../')) return value
  const trailing = pathPart.endsWith('/')
  const abs = normalizeFromRoot(pageDir, pathPart)
  let rel = posix.relative('/' + pageDir.split('/').filter(Boolean).join('/'), abs)
  if (rel === '') rel = '.'
  if (trailing && !rel.endsWith('/')) rel += '/'
  if (!rel.startsWith('.')) rel = './' + rel
  return rel + suffix
}

function relativizeSrcset(pageDir, value) {
  return value
    .split(',')
    .map((part) => {
      const m = /^(\s*)(\S+)(.*)$/.exec(part)
      return m ? m[1] + relativizeUrl(pageDir, m[2]) + m[3] : part
    })
    .join(',')
}

function relativizeCss(pageDir, css) {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (all, q, u) => {
    const r = relativizeUrl(pageDir, u)
    return r === u ? all : `url(${q}${r}${q})`
  })
}

const ATTRS = ['src', 'href', 'action', 'poster', 'data-src', 'data-href', 'data-bg']
const SRCSET_ATTRS = ['srcset', 'data-srcset', 'imagesrcset']

export function relativizeHtml(pageDir, html) {
  // Keep <script> bodies verbatim.
  // `</script\s*>` also matches end tags with trailing whitespace (`</script >`).
  const parts = html.split(/(<script\b[\s\S]*?<\/script\b[^>]*>)/i)
  return parts
    .map((chunk, i) => {
      if (i % 2 === 1) {
        // An import map copied from the home page onto a deeper page (the
        // wrapped policy pages) keeps home-relative "./wp-content/..." values;
        // rebase those, or the block navigation (phone menu) never loads.
        if (/type=["']importmap["']/i.test(chunk) && pageDir !== '/') {
          const depth = pageDir.split('/').filter(Boolean).length
          return chunk.replace(/"\.\/(wp-content|wp-includes)\//g, `"${'../'.repeat(depth)}$1/`)
        }
        // Only the src attribute of a script tag is rewritten.
        return chunk.replace(
          /^(<script\b[^>]*?\ssrc=)(["'])([^"']*)\2/i,
          (a, pre, q, u) => pre + q + relativizeUrl(pageDir, u) + q
        )
      }
      let out = chunk.replace(
        new RegExp(`(\\s(?:${ATTRS.join('|')})=)(["'])([^"']*)\\2`, 'gi'),
        (a, pre, q, u) => pre + q + relativizeUrl(pageDir, u) + q
      )
      out = out.replace(
        new RegExp(`(\\s(?:${SRCSET_ATTRS.join('|')})=)(["'])([^"']*)\\2`, 'gi'),
        (a, pre, q, u) => pre + q + relativizeSrcset(pageDir, u) + q
      )
      out = out.replace(
        /(\sstyle=)(["'])([^"']*)\2/gi,
        (a, pre, q, s) => pre + q + relativizeCss(pageDir, s) + q
      )
      out = out.replace(
        /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
        (a, o, s, c) => o + relativizeCss(pageDir, s) + c
      )
      return out
    })
    .join('')
}

/** Head <link>s to WordPress endpoints that the static copy does not serve. */
export function dropWordPressLinks(html) {
  return (
    html
      // httrack turned dns-prefetch/preconnect hosts into local index.html paths.
      .replace(
        /<link\b[^>]*rel=["'](?:dns-prefetch|preconnect)["'][^>]*href=["']\.[^"']*["'][^>]*>\s*/gi,
        ''
      )
      // Links into the WordPress dashboard or login cannot work on a static copy: keep the text.
      .replace(/<a\b[^>]*href=["'][^"']*wp-(?:admin|login)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi, '$1')
      .replace(
        /<link\b[^>]*\shref=["'][^"']*(?:wp-json|xmlrpc\.php|\/feed\/|comments\/feed|oembed)[^"']*["'][^>]*>\s*/gi,
        ''
      )
  )
}

/**
 * The WordPress site has no site icon, so browsers ask for /favicon.ico at the
 * host root. On github.io that is the ORG site's icon, so point every page that
 * has no icon link at this repo's favicon (the charity's logo).
 */
export function addFavicon(pageDir, html) {
  if (/<link\b[^>]*rel=["'][^"']*icon/i.test(html)) return html
  const depth = pageDir.split('/').filter(Boolean).length
  const href = (depth ? '../'.repeat(depth) : './') + 'favicon.ico'
  return html.replace(/<\/head>/i, `<link rel="icon" href="${href}" sizes="any">\n</head>`)
}

/**
 * Policy pages and 404.html reuse the home page's header, so the menu still
 * marks Home as the current page. Keep a menu link's current-page marker only
 * when the link points at the page it is on (never on the 404 page).
 */
export function fixCurrentMenu(pageDir, html, stripAll = false) {
  const here = normalizeFromRoot(pageDir, '.').replace(/\/$/, '')
  return html.replace(
    /<li\b([^>]*\bcurrent-menu-item\b[^>]*)>(\s*<a\b[^>]*?)\saria-current="page"([^>]*>)/gi,
    (all, li, aOpen, aRest) => {
      const href = /\bhref="([^"]*)"/i.exec(aOpen + aRest)?.[1] ?? ''
      const target = normalizeFromRoot(pageDir, href.replace(/index\.html$/, '')).replace(/\/$/, '')
      if (target === here && !stripAll) return all
      return `<li${li.replace(/\s*\bcurrent-menu-item\b/, '')}>${aOpen}${aRest}`
    }
  )
}

/**
 * The theme footer is a transparent <footer> around a black group, so the
 * template's brand-match script copies the light page background onto the
 * "Supported by" strip. Pin the strip to the footer's black with white text.
 * (!important, because brand-match writes inline styles after load.)
 */
const STRIP_CSS =
  '<style id="ffc-strip-dark">#ffc-standard-footer{background:#000!important;color:#fff!important}</style>'
export function darkFooterStrip(html) {
  if (!html.includes('id="ffc-standard-footer"') || html.includes('id="ffc-strip-dark"'))
    return html
  if (!/<footer class="wp-block-template-part">\s*<div[^>]*has-black-background-color/i.test(html))
    return html
  return html.replace(/<\/head>/i, `${STRIP_CSS}\n</head>`)
}

const NEWSLETTER_JS =
  `function ffcSubscribe(f){var e=f.querySelector('input').value;` +
  `location.href='mailto:${CHARITY_EMAIL}?subject='+encodeURIComponent('Newsletter signup')` +
  `+'&body='+encodeURIComponent('Please add me to the Muck Fichigan Factory newsletter: '+e);return false;}` +
  `function ffcSiteSearch(f){var q=f.querySelector('input').value;` +
  `location.href='https://www.google.com/search?q='+encodeURIComponent('site:${SITE_HOST} '+q);return false;}`

/** WordPress search forms: the "Subscribe" one emails the charity, the rest search via Google. */
export function fixSearchForms(html) {
  let changed = false
  const out = html.replace(
    /<form\b([^>]*class=["'][^"']*wp-block-search[^"']*["'][^>]*)>([\s\S]*?)<\/form>/gi,
    (all, attrs, inner) => {
      if (/onsubmit=/i.test(attrs)) return all
      changed = true
      const isSubscribe = /aria-label=["']Subscribe["']|placeholder=["']Email address["']/i.test(
        inner
      )
      let a = attrs.replace(/\saction=(["'])[^"']*\1/i, '').replace(/\srole=(["'])search\1/i, '')
      a += isSubscribe
        ? ' action="#" onsubmit="return ffcSubscribe(this)"'
        : ' role="search" action="#" onsubmit="return ffcSiteSearch(this)"'
      const body = isSubscribe
        ? inner
            .replace(/type=(["'])search\1/i, 'type="email"')
            .replace(/name=(["'])s\1/i, 'name="email"')
        : inner
      return `<form${a}>${body}</form>`
    }
  )
  if (!changed || out.includes('function ffcSubscribe(')) return out
  return out.replace(/<\/body>(?![\s\S]*<\/body>)/i, `<script>${NEWSLETTER_JS}</script>\n</body>`)
}

const NOT_FOUND_HTML = `
<div class="ffc-not-found" style="max-width:720px;margin:4rem auto;padding:0 1.5rem;text-align:center">
<h1>Page not found</h1>
<p>Sorry, the page you are looking for does not exist or has moved.</p>
<p><a href="./">Go to the home page</a> or email us at <a href="mailto:${CHARITY_EMAIL}">${CHARITY_EMAIL}</a>.</p>
</div>
`

const BASE_SCRIPT =
  `<script>(function(){var p=location.pathname.split('/');` +
  `var root=/\\.github\\.io$/.test(location.hostname)&&p[1]?'/'+p[1]+'/':'/';` +
  `document.write('<base href="'+root+'">');})();</script>`

/** Build 404.html from the (already fixed) home page, in the site's own design. */
export function build404(homeHtml) {
  let html = homeHtml
  const mainOpen = /<main\b[^>]*>/i.exec(html)
  if (mainOpen) {
    const end = html.indexOf('</main>', mainOpen.index)
    if (end !== -1)
      html = html.slice(0, mainOpen.index + mainOpen[0].length) + NOT_FOUND_HTML + html.slice(end)
  }
  html = html.replace(
    /<title>[\s\S]*?<\/title>/i,
    '<title>Page not found – Muck Fichigan Factory</title>'
  )
  html = html.replace(/<link\b[^>]*rel=["']canonical["'][^>]*>\s*/gi, '')
  html = html.replace(/<meta\b[^>]*name=["']robots["'][^>]*>\s*/gi, '')
  html = html.replace(
    /<head\b([^>]*)>/i,
    (h) => `${h}\n${BASE_SCRIPT}\n<meta name="robots" content="noindex">`
  )
  return html
}

function main() {
  if (!existsSync(join(outDir, 'index.html'))) {
    console.error(`ffc-static-fixes: ${outDir}/index.html not found`)
    process.exit(1)
  }
  let changedFiles = 0
  for (const file of walk(outDir)) {
    const rel = relative(outDir, file).split('\\').join('/')
    if (rel.startsWith('_next/') || rel === '404.html') continue
    const pageDir = posix.dirname('/' + rel)
    if (rel.endsWith('.html')) {
      const src = readFileSync(file, 'utf8')
      let html = relativizeHtml(pageDir, src)
      html = dropWordPressLinks(html)
      html = fixSearchForms(html)
      html = addFavicon(pageDir, html)
      html = fixCurrentMenu(pageDir, html)
      html = darkFooterStrip(html)
      if (html !== src) {
        writeFileSync(file, html)
        changedFiles++
      }
    } else if (rel.endsWith('.css') && !rel.startsWith('_next/')) {
      const src = readFileSync(file, 'utf8')
      const css = relativizeCss(pageDir, src)
      if (css !== src) {
        writeFileSync(file, css)
        changedFiles++
      }
    }
  }
  // WordPress date archives and blog pagination answer on the live site
  // (/2023/, /2023/11/, /2023/11/20/, /blog/page/2/) but were not captured.
  // They only list the same three posts, so send them to the blog page.
  for (const dir of ['2023', '2023/11', '2023/11/20', 'blog/page/2']) {
    const file = join(outDir, dir, 'index.html')
    if (existsSync(file)) continue
    const up = '../'.repeat(dir.split('/').length)
    mkdirSync(join(outDir, dir), { recursive: true })
    writeFileSync(
      file,
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Blog – Muck Fichigan Factory</title>` +
        `<meta name="robots" content="noindex"><meta http-equiv="refresh" content="0; url=${up}blog/">` +
        `<link rel="icon" href="${up}favicon.ico"></head><body><p><a href="${up}blog/">Go to the blog</a></p></body></html>\n`
    )
  }
  // Next also exports its template not-found page at /404/ and /_not-found/
  // (FFC placeholders, FFC share card). The site's own 404.html replaces them.
  for (const dir of ['404', '_not-found'])
    rmSync(join(outDir, dir), { recursive: true, force: true })
  writeFileSync(
    join(outDir, '404.html'),
    fixCurrentMenu('/', build404(readFileSync(join(outDir, 'index.html'), 'utf8')), true)
  )
  console.log(`ffc-static-fixes: rewrote ${changedFiles} files, rebuilt 404.html`)
}

if (import.meta.url === `file://${process.argv[1]}`) main()
