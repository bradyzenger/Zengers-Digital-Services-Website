#!/usr/bin/env node
// Checks the ZWD site folder before it goes live. No packages: Node 22+ and Chrome.
//
//   node check-site.mjs <site-folder> [--no-browser] [--external] [--report file.md]
//
// Problems marked FAIL would stop a deploy; WARN ones are reported only.
// Exit code: 0 when nothing failed, 1 when something did, 2 when the checker itself broke.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { spawn } from 'node:child_process';

const DOMAIN = 'zengersdigital.com';
const LIMITS = {
  imageWarn: 500 * 1024,     // one image file
  fileFail: 5 * 1024 * 1024, // any one file
  phoneLoadWarn: 3 * 1024 * 1024, // what a phone downloads before scrolling
};

const args = process.argv.slice(2);
const root = path.resolve(args.find(a => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--report') || '.');
const useBrowser = !args.includes('--no-browser');
const checkExternal = args.includes('--external');
const reportPath = args.includes('--report') ? path.resolve(args[args.indexOf('--report') + 1]) : null;

if (!fs.existsSync(path.join(root, 'index.html'))) {
  console.error(`No index.html in ${root}. Give the site folder.`);
  process.exit(2);
}

// ---------- results ----------
const results = []; // {level, check, where, message}
const fail = (check, where, message) => results.push({ level: 'FAIL', check, where, message });
const warn = (check, where, message) => results.push({ level: 'WARN', check, where, message });
const notes = []; // plain facts for the report (sizes, page weights)

// ---------- files ----------
function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === '.github') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p)); else out.push(p);
  }
  return out;
}
const files = walk(root).map(p => path.relative(root, p).split(path.sep).join('/'));
const fileSet = new Set(files);
const pages = files.filter(f => f.endsWith('.html')).sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)));
const size = f => fs.statSync(path.join(root, f)).size;
const kb = n => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;

// Where GitHub Pages would find a path, or null.
function resolveLocal(rel) {
  rel = rel.replace(/^\/+/, '');
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  if (fileSet.has(rel)) return rel;
  if (fileSet.has(rel + '.html')) return rel + '.html';
  if (fileSet.has(rel + '/index.html')) return rel + '/index.html';
  return null;
}

// Turns a reference found in a file into a site path, or a tag saying what it is.
function classify(ref, fromFile) {
  ref = ref.trim();
  if (!ref || ref.startsWith('#') && ref.length === 1) return { kind: 'skip' };
  if (/^(mailto|tel|sms|javascript|data|blob|about):/i.test(ref)) return { kind: 'skip' };
  if (ref.includes('${') || ref.includes('{{')) return { kind: 'skip' };
  let hash = '';
  const h = ref.indexOf('#');
  if (h >= 0) { hash = decodeURIComponent(ref.slice(h + 1)); ref = ref.slice(0, h); }
  const full = ref;
  ref = ref.replace(/\?.*$/, '');
  const abs = /^(https?:)?\/\/([^/]+)(\/.*)?$/i.exec(ref);
  if (abs) {
    const host = abs[2].toLowerCase();
    if (host === DOMAIN || host === 'www.' + DOMAIN) return { kind: 'local', path: (abs[3] || '/').replace(/^\//, ''), hash, own: true };
    return { kind: 'external', url: (abs[1] ? '' : 'https:') + full };
  }
  if (ref === '') return { kind: 'hash', hash };
  let p;
  try { p = decodeURIComponent(ref); } catch { p = ref; }
  p = p.startsWith('/') ? p.slice(1) : path.posix.join(path.posix.dirname(fromFile), p);
  if (p.startsWith('..')) return { kind: 'outside', path: p };
  return { kind: 'local', path: p.replace(/^\.\//, ''), hash };
}

// ---------- a small HTML reader ----------
const VOID = new Set('area base br col embed hr img input link meta source track wbr'.split(' '));
const OPTIONAL_END = new Set('p li dt dd option optgroup tr td th thead tbody tfoot colgroup rb rt rp html head body'.split(' '));
const RAW = new Set(['script', 'style', 'textarea', 'title']);

function decode(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}
function parseAttrs(tag) {
  const attrs = {};
  const body = tag.replace(/^<[a-zA-Z][\w-]*/, '').replace(/\/?>$/, '');
  const re = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(body))) attrs[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? m[4] ?? '');
  return attrs;
}

function readPage(file) {
  const html = fs.readFileSync(path.join(root, file), 'utf8');
  const nl = [];
  for (let i = 0; i < html.length; i++) if (html[i] === '\n') nl.push(i);
  const lineOf = off => { let lo = 0, hi = nl.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (nl[mid] < off) lo = mid + 1; else hi = mid; } return lo + 1; };

  const page = { file, html, doctype: false, elements: [], ids: new Map(), names: new Set(), scripts: [], styles: [], title: null, tagErrors: [], named: [] };
  const stack = [];
  const addText = t => { for (const el of stack) el.text += t; };

  const open = (name, attrs, off, selfClosed) => {
    const el = { name, attrs, line: lineOf(off), text: '', inLabel: stack.some(s => s.name === 'label'), parents: stack.map(s => s.name) };
    page.elements.push(el);
    if (attrs.id !== undefined) {
      if (page.ids.has(attrs.id)) page.tagErrors.push({ kind: 'dup-id', line: el.line, msg: `id="${attrs.id}" is used twice (first on line ${page.ids.get(attrs.id)})` });
      else page.ids.set(attrs.id, el.line);
    }
    if (attrs.name !== undefined && name === 'a') page.names.add(attrs.name);
    // Text a screen reader would use for the parents' names.
    if (name === 'img' && attrs.alt) addText(' ' + attrs.alt + ' ');
    if (attrs['aria-label'] && stack.length) addText(' ' + attrs['aria-label'] + ' ');
    if (!VOID.has(name) && !selfClosed) stack.push(el);
    return el;
  };
  const close = (name, off) => {
    const idx = stack.map(s => s.name).lastIndexOf(name);
    if (idx < 0) {
      if (!OPTIONAL_END.has(name)) page.tagErrors.push({ kind: 'stray', line: lineOf(off), msg: `</${name}> closes nothing that is open` });
      return;
    }
    while (stack.length > idx + 1) {
      const el = stack.pop();
      if (!OPTIONAL_END.has(el.name)) page.tagErrors.push({ kind: 'unclosed', line: el.line, msg: `<${el.name}> is never closed (the browser closes it at </${name}> on line ${lineOf(off)})` });
      page.named.push(el);
    }
    page.named.push(stack.pop());
  };

  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { addText(decode(html.slice(i))); break; }
    if (lt > i) addText(decode(html.slice(i, lt)));
    if (html.startsWith('<!--', lt)) { const e = html.indexOf('-->', lt + 4); i = e < 0 ? html.length : e + 3; continue; }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const e = html.indexOf('>', lt);
      if (/^<!doctype\s+html/i.test(html.slice(lt, lt + 20))) page.doctype = true;
      i = e < 0 ? html.length : e + 1; continue;
    }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(lt, lt + 80));
    if (!m) { addText('<'); i = lt + 1; continue; }
    let j = lt + m[0].length, q = null;
    for (; j < html.length; j++) { const c = html[j]; if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === '>') break; }
    const raw = html.slice(lt, j + 1);
    const name = m[2].toLowerCase();
    i = j + 1;
    if (m[1]) { close(name, lt); continue; }
    const selfClosed = raw.endsWith('/>');
    const el = open(name, parseAttrs(raw), lt, selfClosed);
    if (RAW.has(name) && !selfClosed) {
      const endRe = new RegExp(`</${name}\\s*>`, 'ig');
      endRe.lastIndex = i;
      const e = endRe.exec(html);
      const end = e ? e.index : html.length;
      const content = html.slice(i, end);
      if (name === 'script') page.scripts.push({ attrs: el.attrs, content, line: el.line });
      else if (name === 'style') page.styles.push({ content, line: el.line });
      else if (name === 'title' && !el.parents.includes('svg')) page.title = decode(content).trim();
      else addText(decode(content));
      i = end;
    }
  }
  while (stack.length) {
    const el = stack.pop();
    if (!OPTIONAL_END.has(el.name)) page.tagErrors.push({ kind: 'unclosed', line: el.line, msg: `<${el.name}> is never closed` });
    page.named.push(el);
  }
  return page;
}

// ---------- read every page ----------
const parsed = new Map(pages.map(p => [p, readPage(p)]));
const refsByPage = new Map(); // page -> Set of local files it uses
const externalRefs = new Map(); // url -> first place seen
const hashRefs = []; // {from, line, target, hash}

function useRef(page, line, ref, what, scriptOnly = false) {
  const c = classify(ref, page);
  if (c.kind === 'skip') return;
  if (c.kind === 'external') { if (!externalRefs.has(c.url)) externalRefs.set(c.url, `${page}:${line}`); return; }
  if (c.kind === 'outside') { fail('Broken links and files', `${page}:${line}`, `${what} "${ref}" points outside the site folder`); return; }
  if (c.kind === 'hash') { hashRefs.push({ from: page, line, target: page, hash: c.hash }); return; }
  const found = resolveLocal(c.path);
  if (!found) {
    // A script may only name a file for a part that's switched off; the browser run catches real 404s.
    if (scriptOnly) warn('Broken links and files', `${page}:${line}`, `${what} "${ref}", which isn't in the site (fine if that part is switched off)`);
    else fail('Broken links and files', `${page}:${line}`, `${what} "${ref}": there is no such file`);
    return;
  }
  if (!refsByPage.has(page)) refsByPage.set(page, new Set());
  refsByPage.get(page).add(found);
  if (c.hash && found.endsWith('.html')) hashRefs.push({ from: page, line, target: found, hash: c.hash });
}

function cssUrls(css, page, line, base) {
  css = css.replace(/url\(\s*"data:[^"]*"\s*\)|url\(\s*'data:[^']*'\s*\)/g, m => m.replace(/[^\n]/g, ' '));
  for (const m of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
    if (m[2].startsWith('#')) continue;
    // Paths in a separate CSS file are relative to that file.
    const ref = base && !/^([a-z]+:|\/)/i.test(m[2]) ? path.posix.join(path.posix.dirname(base), m[2]) : m[2];
    useRef(page, typeof line === 'number' ? line + css.slice(0, m.index).split('\n').length - 1 : line, base ? '/' + ref : ref, 'CSS image or font');
  }
}

// Paths to media that scripts load (the 3D models, films, sound), found in quoted strings.
function scriptPaths(js, page, line) {
  js = js.replace(/(^|[\s;,{}()])\/\/[^\n]*/g, (m, a) => a + m.slice(a.length).replace(/[^\n]/g, ' '));
  for (const m of js.matchAll(/(['"`])((?:\.{0,2}\/)?(?:media|examples|work)\/[^'"`\s${}()]+?\.(?:webp|png|jpe?g|svg|gif|avif|mp4|webm|mp3|ogg|wav|woff2?|ttf|zwdm|json|js|glb|bin|ktx2))\1/g)) {
    const at = typeof line === 'number' ? line + js.slice(0, m.index).split('\n').length - 1 : line;
    useRef(page, at, m[2], 'A script names', true);
  }
}

const jsFilesUsed = new Map(); // js file -> page that loads it

for (const page of parsed.values()) {
  const f = page.file;
  for (const el of page.elements) {
    const a = el.attrs, n = el.name;
    if (n === 'a' || n === 'area') { if (a.href !== undefined) useRef(f, el.line, a.href, 'Link'); }
    if (n === 'link' && a.href && !/canonical|alternate|preconnect|dns-prefetch/i.test(a.rel || '')) useRef(f, el.line, a.href, `<link rel="${a.rel}">`);
    if (n === 'link' && /canonical/i.test(a.rel || '') && a.href) {
      const c = classify(a.href, f);
      if (c.kind !== 'local' || !c.own) fail('Search setup', `${f}:${el.line}`, `the canonical link "${a.href}" isn't a full ${DOMAIN} address`);
      else if (!resolveLocal(c.path)) fail('Search setup', `${f}:${el.line}`, `the canonical link "${a.href}" points to a page that doesn't exist`);
    }
    for (const at of ['src', 'poster', 'data', 'data-src', 'data-poster']) if (a[at] && ['img', 'script', 'source', 'video', 'audio', 'iframe', 'track', 'embed', 'object', 'input'].includes(n)) useRef(f, el.line, a[at], `<${n} ${at}>`);
    for (const at of ['srcset', 'data-srcset', 'imagesrcset']) if (a[at]) for (const part of a[at].split(',')) { const u = part.trim().split(/\s+/)[0]; if (u) useRef(f, el.line, u, `<${n} ${at}>`); }
    if (n === 'meta' && /^(og:image|og:url|twitter:image)$/i.test(a.property || a.name || '') && a.content) useRef(f, el.line, a.content, `<meta ${a.property || a.name}>`);
    if (n === 'form' && a.action && !/^https?:/i.test(a.action)) useRef(f, el.line, a.action, 'Form action');
    if (a.style) cssUrls(a.style, f, el.line);
  }
  for (const s of page.styles) cssUrls(s.content, f, s.line);
  for (const s of page.scripts) {
    if (s.attrs.src) {
      const c = classify(s.attrs.src, f);
      if (c.kind === 'local') { const found = resolveLocal(c.path); if (found && !jsFilesUsed.has(found)) jsFilesUsed.set(found, f); }
    } else if (/ld\+json/i.test(s.attrs.type || '')) {
      try {
        const walkLd = v => { if (typeof v === 'string') { if (/^https:\/\/(www\.)?zengersdigital\.com\/[^#]*$/.test(v)) useRef(f, s.line, v, 'The search data (JSON-LD) names'); } else if (v && typeof v === 'object') Object.values(v).forEach(walkLd); };
        walkLd(JSON.parse(s.content));
      } catch (e) { fail('Search setup', `${f}:${s.line}`, `the structured data (JSON-LD) block isn't valid JSON: ${e.message}`); }
    } else {
      scriptPaths(s.content, f, s.line);
      for (const m of s.content.matchAll(/import\s*(?:[^'"]*from\s*)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) useRef(f, s.line, m[1] || m[2], 'A script imports');
    }
  }
}
// Script files: the media they load (paths count from the page that runs them).
for (const [js, pageFile] of jsFilesUsed) if (/\.m?js$/.test(js)) scriptPaths(fs.readFileSync(path.join(root, js), 'utf8'), pageFile, `(in ${js})`);

// Links to a #part of a page.
for (const h of hashRefs) {
  const t = parsed.get(h.target);
  if (!t || h.hash === '' || h.hash === 'top') continue;
  if (!t.ids.has(h.hash) && !t.names.has(h.hash)) fail('Broken links and files', `${h.from}:${h.line}`, `link to "#${h.hash}"${h.target !== h.from ? ` on ${h.target}` : ''}: no part of the page has that id`);
}

// ---------- HTML and accessibility, page by page ----------
for (const page of parsed.values()) {
  const f = page.file;
  const at = line => `${f}:${line}`;
  const noindex = page.elements.some(e => e.name === 'meta' && /robots/i.test(e.attrs.name || '') && /noindex/i.test(e.attrs.content || ''));
  const redirect = page.elements.some(e => e.name === 'meta' && /refresh/i.test(e.attrs['http-equiv'] || ''));
  page.noindex = noindex; page.redirect = redirect;

  if (!page.doctype) fail('HTML errors', f, 'no <!DOCTYPE html> at the top');
  for (const e of page.tagErrors) fail('HTML errors', at(e.line), e.msg);
  const html = page.elements.find(e => e.name === 'html');
  if (!html?.attrs.lang) fail('Accessibility', f, '<html> has no lang (screen readers need the language)');
  if (!page.title) fail('HTML errors', f, 'no <title>');
  if (!page.elements.some(e => e.name === 'meta' && e.attrs.name === 'viewport')) fail('Phone layout', f, 'no <meta name="viewport"> (phones would show the desktop page shrunk)');
  if (!noindex && !redirect && !page.elements.some(e => e.name === 'meta' && e.attrs.name === 'description' && e.attrs.content?.trim())) warn('Search setup', f, 'no meta description');

  const labelFor = new Set(page.elements.filter(e => e.name === 'label' && e.attrs.for).map(e => e.attrs.for));
  const h1s = page.elements.filter(e => e.name === 'h1');
  if (!redirect && h1s.length === 0) warn('Accessibility', f, 'no <h1> heading');
  if (h1s.length > 1) warn('Accessibility', f, `${h1s.length} <h1> headings (lines ${h1s.map(e => e.line).join(', ')})`);

  for (const e of page.elements) {
    const a = e.attrs;
    const hidden = a['aria-hidden'] === 'true' || a.hidden !== undefined || e.parents.includes('template');
    if (e.name === 'img' && a.alt === undefined) fail('Accessibility', at(e.line), `image "${a.src || a['data-src'] || ''}" has no alt text (use alt="" if it's decoration)`);
    if (e.name === 'iframe' && !a.title) fail('Accessibility', at(e.line), 'an <iframe> has no title');
    if (['input', 'select', 'textarea'].includes(e.name)) {
      const type = (a.type || 'text').toLowerCase();
      if (!['hidden', 'submit', 'button', 'reset', 'image'].includes(type) && !hidden) {
        const ok = e.inLabel || (a.id && labelFor.has(a.id)) || a['aria-label'] || a['aria-labelledby'] || a.title;
        if (!ok) fail('Accessibility', at(e.line), `a form field (${e.name}${a.name ? ` name="${a.name}"` : ''}) has no label`);
      }
      if (type === 'image' && !a.alt) fail('Accessibility', at(e.line), 'an image button has no alt text');
    }
    if (a['aria-labelledby']) for (const id of a['aria-labelledby'].split(/\s+/)) if (id && !page.ids.has(id)) fail('Accessibility', at(e.line), `aria-labelledby points to "${id}", which isn't on the page`);
    if (a.tabindex && +a.tabindex > 0) warn('Accessibility', at(e.line), `tabindex="${a.tabindex}" changes the keyboard order`);
  }
  // Names that need the element's text (known once the element has closed).
  for (const e of page.named) {
    const a = e.attrs;
    if (a['aria-hidden'] === 'true' || a.hidden !== undefined || e.parents.includes('template')) continue;
    const name = (e.text + ' ' + (a['aria-label'] || '') + ' ' + (a.title || '') + (a['aria-labelledby'] ? ' x' : '')).trim();
    if (e.name === 'a' && a.href !== undefined && !name) fail('Accessibility', at(e.line), `a link to "${a.href}" has no text or label`);
    if (e.name === 'button' && !name) fail('Accessibility', at(e.line), 'a button has no text or label');
    if (/^h[1-6]$/.test(e.name) && !name) fail('Accessibility', at(e.line), `an empty <${e.name}> heading`);
  }
  // Heading levels that skip (h2 straight to h4).
  let last = 0;
  for (const e of page.elements.filter(e => /^h[1-6]$/.test(e.name) && !e.parents.includes('template'))) {
    const lv = +e.name[1];
    if (last && lv > last + 1) warn('Accessibility', at(e.line), `heading jumps from h${last} to h${lv}`);
    last = lv;
  }
  // House rules from the ZWD CLAUDE.md.
  // No email address on the public site, not even in a comment; concept sites use example.com only.
  for (const m of page.html.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
    if (/\.(png|jpe?g|webp|svg|gif|js|css|woff2?)$/i.test(m[0]) || /@\d+x\./.test(m[0])) continue;
    if (/@example\.(com|org|net)$/i.test(m[0])) continue;
    fail('House rules', `${f}:${page.html.slice(0, m.index).split('\n').length}`, `an email address is in the page ("${m[0]}"); no email address goes on the public site`);
  }
  for (const m of page.html.matchAll(/>[^<]*\bGAP\b[^<]*</g)) warn('House rules', f, `"GAP" in the page text: "${m[0].slice(1, -1).trim().slice(0, 80)}" (missing things are labelled "Placeholder")`);
}

// Concept sites keep noindex; real pages don't have it.
for (const page of parsed.values()) {
  if (page.file.startsWith('examples/') && !page.noindex) fail('Search setup', page.file, 'this concept site must keep its noindex tag');
  if (!page.file.startsWith('examples/') && page.noindex) fail('Search setup', page.file, 'has a noindex tag, so search engines will drop it');
}

// ---------- the whole site ----------
const cname = fileSet.has('CNAME') ? fs.readFileSync(path.join(root, 'CNAME'), 'utf8').trim() : null;
if (cname !== DOMAIN) fail('House rules', 'CNAME', cname === null ? 'the CNAME file is missing (it holds the domain)' : `CNAME says "${cname}", not ${DOMAIN}`);
if (!fileSet.has('favicon.ico')) warn('Site files', 'favicon.ico', 'no favicon.ico');
if (!fileSet.has('robots.txt')) fail('Search setup', 'robots.txt', 'missing');
else {
  const robots = fs.readFileSync(path.join(root, 'robots.txt'), 'utf8');
  if (/^\s*Disallow:\s*\/\s*$/im.test(robots)) fail('Search setup', 'robots.txt', 'it blocks the whole site from search engines');
  if (!/^\s*Sitemap:\s*https:\/\/zengersdigital\.com\/sitemap\.xml/im.test(robots)) warn('Search setup', 'robots.txt', "it doesn't point to the sitemap");
}
if (!fileSet.has('sitemap.xml')) fail('Search setup', 'sitemap.xml', 'missing');
else {
  const sm = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
  const inMap = new Set();
  for (const m of sm.matchAll(/<(?:image:)?loc>([^<]+)<\/(?:image:)?loc>/g)) {
    const c = classify(m[1], 'sitemap.xml');
    const found = c.kind === 'local' ? resolveLocal(c.path) : null;
    if (!found) fail('Search setup', 'sitemap.xml', `lists "${m[1]}", which doesn't exist`);
    else inMap.add(found);
  }
  for (const page of parsed.values()) if (!page.noindex && !page.redirect && !inMap.has(page.file) && page.file !== 'index.html') warn('Search setup', 'sitemap.xml', `${page.file} isn't in the sitemap`);
}
const three = 'media/three.module.min.js';
if (fileSet.has(three) && !/@license[\s\S]{0,200}MIT/.test(fs.readFileSync(path.join(root, three), 'utf8').slice(0, 400))) fail('House rules', three, 'the Three.js license comment at the top is gone (the MIT license requires it)');

// Files that must never be in the public site.
for (const f of files) {
  const base = path.posix.basename(f);
  if (/^(CLAUDE|GEMINI|AGENTS|README)\.md$/i.test(base) || /\.(md|py|blend|blend1|command|env|key|pem)$/i.test(base) || base === '.env' || f.startsWith('resources/'))
    fail('House rules', f, 'this file must never be uploaded (notes, sources or tools)');
  if (base === '.DS_Store') warn('Site files', f, 'a Mac .DS_Store file (harmless, but it shouldn\'t be uploaded)');
}

// Sizes.
const used = new Set([...refsByPage.values()].flatMap(s => [...s]));
for (const f of files) {
  const n = size(f);
  if (n > LIMITS.fileFail) fail('Page weight', f, `${kb(n)}; one file over ${kb(LIMITS.fileFail)}`);
  else if (/\.(webp|png|jpe?g|gif|avif|svg)$/i.test(f) && n > LIMITS.imageWarn) warn('Page weight', f, `image is ${kb(n)} (over ${kb(LIMITS.imageWarn)})`);
}
const unused = files.filter(f => !f.endsWith('.html') && !used.has(f) && !/^(CNAME|robots\.txt|sitemap\.xml|favicon\.ico)$/.test(f) && !f.endsWith('.DS_Store'));
if (unused.length) notes.push(`Files no page or script was seen to use (${unused.length}; scripts can build paths this check can't see, so treat as a list to look at, not a fault): ${unused.join(', ')}`);
const tally = (page, n) => page.elements.filter(e => e.name === n && !e.parents.includes('template')).length;
notes.push('What the reader saw on each page (to compare with a count of your own): ' + [...parsed.values()].map(p => `${p.file} ${tally(p, 'img')} images, ${tally(p, 'a')} links, ${tally(p, 'input') + tally(p, 'select') + tally(p, 'textarea')} fields, ${tally(p, 'button')} buttons`).join('; '));
notes.push(`The site folder: ${files.length} files, ${kb(files.reduce((s, f) => s + size(f), 0))}, ${pages.length} pages.`);

// ---------- outside links ----------
async function checkExternalLinks() {
  const urls = [...externalRefs.keys()].filter(u => !/fonts\.(googleapis|gstatic)\.com\/?$/.test(u));
  let n = 0;
  await Promise.all(urls.map(async url => {
    const where = externalRefs.get(url);
    for (const method of ['HEAD', 'GET']) {
      try {
        const r = await fetch(url, { method, redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0 (site link check)' } });
        if (r.ok || [401, 403, 429, 999].includes(r.status)) { n++; return; }
        if (method === 'GET') warn('Outside links', where, `${url} answered ${r.status}`);
      } catch (e) {
        if (method === 'GET') warn('Outside links', where, `${url} didn't answer (${e.cause?.code || e.name})`);
      }
    }
  }));
  notes.push(`Outside links checked: ${urls.length} (${n} answered).`);
}

// ---------- the pages in a real browser ----------
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', ico: 'image/x-icon', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', xml: 'application/xml', txt: 'text/plain' };

function serve() {
  // Answers like GitHub Pages: /faq finds faq.html, a missing file is a 404, video supports ranges.
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const found = resolveLocal(p);
    if (!found) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
    const full = path.join(root, found);
    const total = fs.statSync(full).size;
    const type = MIME[found.split('.').pop().toLowerCase()] || 'application/octet-stream';
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (range) {
      const start = range[1] ? +range[1] : total - +range[2];
      const end = range[1] && range[2] ? Math.min(+range[2], total - 1) : total - 1;
      res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': end - start + 1, 'accept-ranges': 'bytes' });
      fs.createReadStream(full, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'content-type': type, 'content-length': total, 'accept-ranges': 'bytes' });
      fs.createReadStream(full).pipe(res);
    }
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

function findChrome() {
  const c = [process.env.CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return c.find(p => p && fs.existsSync(p));
}

async function browserChecks() {
  const chrome = findChrome();
  // On GitHub's machines a missing Chrome must stop the deploy, not quietly skip the browser checks.
  if (!chrome) { (process.env.GITHUB_ACTIONS ? fail : warn)('Pages in a browser', '-', 'no Chrome found, so the pages were not opened (set CHROME to its path)'); return; }
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'zwd-check-'));
  const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    // GitHub's Linux machines have no graphics chip: software WebGL there (the site then shows its no-3D version).
    ...(process.platform === 'linux' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] : []), '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--hide-scrollbars', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((res, rej) => {
    let buf = '';
    const t = setTimeout(() => rej(new Error('Chrome did not start')), 20000);
    proc.stderr.on('data', d => { buf += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); res(m[1]); } });
  });
  const ws = new WebSocket(wsUrl);
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let nextId = 1;
  const waiting = new Map(), listeners = new Set();
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && waiting.has(msg.id)) { const w = waiting.get(msg.id); waiting.delete(msg.id); msg.error ? w.rej(new Error(msg.error.message)) : w.res(msg.result); }
    else for (const l of listeners) l(msg);
  });
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const id = nextId++; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const sizes = [{ name: 'desktop', width: 1440, height: 900, mobile: false }, { name: 'phone', width: 390, height: 844, mobile: true }];
  const weights = [];
  try {
    for (const page of parsed.values()) {
      for (const vp of sizes) {
        const label = `${page.file} (${vp.name}, ${vp.width} px)`;
        const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
        const seen = { errors: [], bad: [], bytes: 0, loadBytes: null, loaded: false, urls: new Map(), per: new Map() };
        const on = msg => {
          if (msg.sessionId !== sessionId) return;
          const p = msg.params;
          if (msg.method === 'Runtime.exceptionThrown') {
            const d = p.exceptionDetails;
            seen.errors.push(`script error: ${(d.exception?.description || d.text || '').split('\n')[0]}${d.url ? ` (${d.url.replace(origin + '/', '')}:${d.lineNumber + 1})` : ''}`);
          }
          if (msg.method === 'Runtime.consoleAPICalled' && p.type === 'error') seen.errors.push(`console error: ${p.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 200)}`);
          if (msg.method === 'Network.responseReceived' && p.response.url.startsWith(origin) && p.response.status >= 400) seen.bad.push(`${p.response.url.replace(origin + '/', '')} answered ${p.response.status}`);
          if (msg.method === 'Network.loadingFailed' && !/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(p.errorText) && !p.canceled) seen.bad.push(`a request failed: ${p.errorText}`);
          if (msg.method === 'Network.responseReceived') seen.urls.set(p.requestId, p.response.url.replace(origin + '/', ''));
          if (msg.method === 'Network.loadingFinished') {
            seen.bytes += p.encodedDataLength;
            const u = seen.urls.get(p.requestId) || '?';
            seen.per.set(u, (seen.per.get(u) || 0) + p.encodedDataLength);
          }
          if (msg.method === 'Page.loadEventFired') seen.loaded = true;
        };
        listeners.add(on);
        await send('Runtime.enable', {}, sessionId);
        await send('Network.enable', {}, sessionId);
        await send('Page.enable', {}, sessionId);
        await send('Network.setCacheDisabled', { cacheDisabled: true }, sessionId);
        // Never send the contact form or a payment while checking.
        await send('Network.setBlockedURLs', { urls: ['*formspree.io*', '*stripe.com*', '*buy.stripe*'] }, sessionId);
        await send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: vp.mobile ? 3 : 1, mobile: vp.mobile }, sessionId);
        if (vp.mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
        await send('Page.navigate', { url: `${origin}/${page.file}` }, sessionId);
        for (let t = 0; t < 300 && !seen.loaded; t++) await sleep(100);
        if (!seen.loaded) seen.errors.push("the page didn't finish loading in 30 seconds");
        await sleep(2500);
        seen.loadBytes = seen.bytes;
        // Scroll to the bottom in steps, so scroll-driven parts run too. Flights hold the page still for
        // a few seconds, so keep going until the bottom is reached or nothing has moved for 15 s.
        if (!page.redirect) {
          let still = 0;
          for (let s = 0; s < 400 && still < 50; s++) {
            const r = await send('Runtime.evaluate', { expression: `(() => { const b = scrollY; scrollBy(0, innerHeight * 0.8); return { moved: scrollY !== b, end: scrollY + innerHeight >= document.documentElement.scrollHeight - 2 }; })()`, returnByValue: true }, sessionId).catch(() => null);
            const v = r?.result?.value;
            if (!v || v.end) break;
            still = v.moved ? 0 : still + 1;
            await sleep(300);
          }
          await sleep(1500);
          // Anything sticking out past the screen's edge: it scrolls sideways, or (with overflow-x hidden) is cut off.
          const ov = await send('Runtime.evaluate', { returnByValue: true, expression: `(() => {
            const W = document.documentElement.clientWidth, out = [], seenEls = [];
            const pageWide = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0) - innerWidth;
            for (const el of document.body.querySelectorAll('*')) {
              if (seenEls.some(p => p.contains(el))) continue;
              const r = el.getBoundingClientRect();
              if (r.width <= 1 || r.height <= 1 || (r.right <= W + 1 && r.left >= -1)) continue;
              const cs = getComputedStyle(el);
              if (cs.visibility === 'hidden' || cs.position === 'fixed' || cs.opacity === '0' || el.closest('[aria-hidden="true"],[hidden],template,svg *')) continue;
              let p = el.parentElement, clipped = false;
              while (p && p !== document.body && p !== document.documentElement) {
                if (getComputedStyle(p).overflowX !== 'visible') { const pr = p.getBoundingClientRect(); if (pr.right <= W + 1 && pr.left >= -1) { clipped = true; break; } }
                p = p.parentElement;
              }
              if (clipped) continue;
              seenEls.push(el);
              const name = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
              out.push(name + ' (' + Math.round(r.left) + ' to ' + Math.round(r.right) + ' px)');
            }
            return { pageWide, out: out.slice(0, 8), more: Math.max(0, out.length - 8) };
          })()` }, sessionId).catch(() => null);
          const o = ov?.result?.value;
          if (o && vp.mobile) {
            if (o.pageWide > 1) fail('Phone layout', label, `the page is ${o.pageWide} px wider than the screen, so it scrolls sideways`);
            if (o.out.length) fail('Phone layout', label, `${o.out.length + o.more} part${o.out.length + o.more > 1 ? 's' : ''} run past the screen's edge (cut off or scrolling sideways): ${o.out.join('; ')}${o.more ? ` and ${o.more} more` : ''}`);
          }
        }
        listeners.delete(on);
        await send('Target.closeTarget', { targetId });
        for (const e of [...new Set(seen.errors)]) fail('Pages in a browser', label, e);
        for (const e of [...new Set(seen.bad)]) fail('Pages in a browser', label, e);
        if (!page.redirect) weights.push({ page: page.file, vp: vp.name, load: seen.loadBytes, total: seen.bytes, top: [...seen.per].sort((a, b) => b[1] - a[1]).slice(0, 5).filter(x => x[1] > 150 * 1024) });
        if (vp.mobile && !page.redirect && seen.loadBytes > LIMITS.phoneLoadWarn) warn('Page weight', label, `a phone downloads ${kb(seen.loadBytes)} in its first few seconds, before any scrolling (over ${kb(LIMITS.phoneLoadWarn)})`);
      }
    }
  } finally {
    ws.close(); server.close();
    const exited = new Promise(r => proc.once('exit', r));
    proc.kill();
    await Promise.race([exited, sleep(5000)]);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the OS clears its temp folder */ }
  }
  notes.push('What each page downloads (from this computer, cache off): in its first few seconds, background loading included / after scrolling to the end\n' +
    weights.map(w => `  ${w.page} ${w.vp}: ${kb(w.load)} / ${kb(w.total)}${w.top.length ? `; biggest: ${w.top.map(([u, n]) => `${u.replace(/^https?:\/\//, '')} ${kb(n)}`).join(', ')}` : ''}`).join('\n'));
}

// ---------- run and report ----------
try {
  if (checkExternal) await checkExternalLinks();
  if (useBrowser) await browserChecks();
} catch (e) {
  console.error(`The checker broke: ${e.stack || e}`);
  process.exit(2);
}

const order = ['Broken links and files', 'Pages in a browser', 'HTML errors', 'Accessibility', 'Phone layout', 'Search setup', 'House rules', 'Page weight', 'Site files', 'Outside links'];
const fails = results.filter(r => r.level === 'FAIL'), warns = results.filter(r => r.level === 'WARN');
let out = `# Site check: ${root}\n\n`;
out += fails.length ? `**${fails.length} problem${fails.length > 1 ? 's' : ''} would stop a deploy**, plus ${warns.length} warning${warns.length === 1 ? '' : 's'}.\n` : `**Nothing would stop a deploy.** ${warns.length} warning${warns.length === 1 ? '' : 's'}.\n`;
out += `Checked: links and files, #links, HTML structure, accessibility basics, search setup, house rules, file sizes${useBrowser ? ', every page opened in Chrome at 1440 and 390 px and scrolled to the end' : ''}${checkExternal ? ', outside links' : ''}.\n`;
for (const level of ['FAIL', 'WARN']) {
  const list = results.filter(r => r.level === level);
  if (!list.length) continue;
  out += `\n## ${level === 'FAIL' ? 'Would stop a deploy' : 'Warnings'}\n`;
  for (const check of order) {
    const items = list.filter(r => r.check === check);
    if (!items.length) continue;
    out += `\n### ${check} (${items.length})\n`;
    for (const r of items) out += `- ${r.where}: ${r.message}\n`;
  }
}
if (notes.length) out += `\n## Notes\n${notes.map(n => `- ${n}`).join('\n')}\n`;
console.log(out);
if (reportPath) fs.writeFileSync(reportPath, out);
process.exit(fails.length ? 1 : 0);
