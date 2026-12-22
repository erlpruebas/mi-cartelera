'use strict';

const $ = (id) => document.getElementById(id);
const storageKey = 'mi-cartelera:links:v1';
const typeLabels = { movie: 'Película', series: 'Serie', other: 'Sin clasificar' };
const itemDialog = $('item-dialog');
const importDialog = $('import-dialog');
const captureDialog = $('capture-dialog');
let entries = readEntries();
let currentType = 'all';
let editingUrl = '';
let candidates = [];
let selected = new Set();
let toastTimer;
let lookupTimer;
let lookupRequest;
const guess = new Map();

function webUrl(value, base) {
  if (typeof value !== 'string' || value.length > 4096) return '';
  try {
    const url = new URL(value.trim(), base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    return url.href;
  } catch {
    return '';
  }
}

function cleanText(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function sourceName(url) {
  return new URL(url).hostname.replace(/^www\./i, '');
}

function titleFromUrl(url) {
  const slug = new URL(url).pathname.split('/').filter(Boolean).at(-1);
  if (!slug || /^(?:tt)?\d+$/i.test(slug)) return sourceName(url);
  try {
    return decodeURIComponent(slug).replace(/[-_]+/g, ' ').replace(/^./u, (first) => first.toUpperCase());
  } catch {
    return sourceName(url);
  }
}

function normalizeEntry(raw) {
  const url = webUrl(raw?.url);
  if (!url) return null;
  return {
    url,
    title: cleanText(raw.title, 200) || cleanText(titleFromUrl(url), 200) || sourceName(url),
    type: Object.hasOwn(typeLabels, raw.type) ? raw.type : 'other',
    description: cleanText(raw.description, 800),
    image: webUrl(raw.image)
  };
}

function normalizeList(raw) {
  if (!Array.isArray(raw)) return [];
  const byUrl = new Map();
  for (const item of raw) {
    const entry = normalizeEntry(item);
    if (entry && !byUrl.has(entry.url)) byUrl.set(entry.url, entry);
  }
  return [...byUrl.values()];
}

function readEntries() {
  try {
    return normalizeList(JSON.parse(localStorage.getItem(storageKey)));
  } catch {
    return [];
  }
}

function saveEntries(next) {
  localStorage.setItem(storageKey, JSON.stringify(next));
  entries = next;
  render();
}

function report(text) {
  const status = $('status');
  window.clearTimeout(toastTimer);
  status.textContent = text;
  status.hidden = false;
  toastTimer = window.setTimeout(() => { status.hidden = true; }, 4500);
}

function error(id, message = '') {
  const node = $(id);
  node.textContent = message;
  node.hidden = !message;
}

function searchable(value) {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

function render() {
  const query = searchable($('search').value.trim());
  const matching = entries.filter((entry) => {
    const matchesType = currentType === 'all' || entry.type === currentType;
    const text = [entry.title, entry.description, sourceName(entry.url)].join(' ');
    return matchesType && searchable(text).includes(query);
  });
  $('count').textContent = `${entries.length} ${entries.length === 1 ? 'enlace' : 'enlaces'}`;
  $('toolbar').hidden = !entries.length;
  $('export-button').hidden = !entries.length;
  $('empty').hidden = Boolean(matching.length);
  $('empty-title').textContent = entries.length ? 'No hay enlaces con este filtro' : 'Aún no tienes enlaces guardados';
  $('empty-detail').textContent = entries.length ? 'Cambia el filtro o prueba otra búsqueda.' : 'Añade un enlace o importa varias pestañas a la vez.';
  const cards = $('cards');
  const fragment = document.createDocumentFragment();
  for (const entry of matching) fragment.append(makeCard(entry));
  cards.replaceChildren(fragment);
  cards.hidden = !matching.length;
}

function makeCard(entry) {
  const card = $('card-template').content.firstElementChild.cloneNode(true);
  card.dataset.type = entry.type;
  card.querySelector('h3').textContent = entry.title;
  card.querySelector('.card-type').textContent = typeLabels[entry.type];
  card.querySelector('.card-source').textContent = sourceName(entry.url);
  card.querySelector('.poster-initial').textContent = Array.from(entry.title)[0]?.toUpperCase() || '·';
  const img = card.querySelector('img');
  if (entry.image) {
    img.addEventListener('load', () => { img.hidden = false; }, { once: true });
    img.addEventListener('error', () => { img.remove(); }, { once: true });
    img.hidden = false;
    img.src = entry.image;
  }
  const description = card.querySelector('.card-description');
  description.textContent = entry.description;
  description.hidden = !entry.description;
  const link = card.querySelector('.card-link');
  link.href = entry.url;
  link.setAttribute('aria-label', `Abrir enlace de ${entry.title} en una pestaña nueva`);
  const edit = card.querySelector('.edit-button');
  edit.setAttribute('aria-label', `Editar ${entry.title}`);
  edit.addEventListener('click', () => showItem(entry, entry.url));
  return card;
}

function showItem(raw = {}, originalUrl = '') {
  resetLookup();
  editingUrl = originalUrl;
  $('item-form').reset();
  $('item-heading').textContent = originalUrl ? 'Editar enlace' : 'Añadir enlace';
  $('delete-button').hidden = !originalUrl;
  for (const key of ['url', 'title', 'description', 'image']) $(key).value = raw[key] || '';
  $('type').value = raw.type || 'other';
  $('lookup-button').disabled = !webUrl(raw.url);
  error('item-error');
  if (!itemDialog.open) itemDialog.showModal();
  $(raw.url ? 'title' : 'url').focus();
}

function stopLookup() {
  window.clearTimeout(lookupTimer);
  lookupRequest?.abort();
  lookupRequest = undefined;
}

function resetLookup() {
  stopLookup();
  guess.clear();
  $('lookup-status').textContent = '';
  $('lookup-options').replaceChildren();
  $('lookup-options').hidden = true;
}

function useDetails(raw) {
  const values = {
    title: cleanText(raw?.title, 200),
    description: cleanText(raw?.description, 800),
    image: webUrl(raw?.image),
    type: Object.hasOwn(typeLabels, raw?.type) ? raw.type : 'other'
  };
  for (const [key, value] of Object.entries(values)) {
    const input = $(key);
    const empty = key === 'type' ? input.value === 'other' : !input.value.trim();
    if (!value || (key === 'type' && value === 'other')) continue;
    if (empty || guess.get(key) === input.value) {
      input.value = value;
      guess.set(key, value);
    }
  }
}

function showMatches(options) {
  const list = $('lookup-options');
  list.replaceChildren();
  list.hidden = !options.length;
  for (const item of options) {
    const button = document.createElement('button');
    const year = item.year && !item.title.includes(item.year) ? ` (${item.year})` : '';
    const type = Object.hasOwn(typeLabels, item.type) && item.type !== 'other' ? ` · ${typeLabels[item.type]}` : '';
    button.type = 'button';
    button.textContent = `${item.title}${year}${type}`;
    button.addEventListener('click', () => {
      useDetails(item);
      showMatches([]);
      sayLookupResult(item);
      $('title').focus();
    });
    list.append(button);
  }
}

function sayLookupResult(item) {
  let message = 'Prueba a escribir el título y pulsa «Buscar ficha».';
  if (item?.title) {
    message = item.description && item.image
      ? 'Ficha rellenada. Puedes revisarla antes de guardar.'
      : 'He encontrado parte de la ficha. Puedes completar los campos que falten.';
  }
  $('lookup-status').textContent = message;
}

async function autoFillDetails() {
  stopLookup();
  const url = webUrl($('url').value);
  if (!url || !itemDialog.open) return;
  const manualTitle = $('title').value.trim();
  const title = manualTitle === guess.get('title') ? '' : manualTitle;
  const active = new AbortController();
  lookupRequest = active;
  $('lookup-button').disabled = true;
  $('lookup-status').textContent = 'Buscando datos de la ficha…';
  showMatches([]);
  try {
    throw new Error('Búsqueda automática no disponible en modo local');
    const response = await fetch('/api/ficha', {
      method: 'POST', signal: active.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, title })
    });
    const { item, options } = await response.json();
    if (lookupRequest !== active || !itemDialog.open) return;
    if (!response.ok) throw new Error('La búsqueda no está disponible');
    if (item) useDetails(item);
    const matches = Array.isArray(options) ? options.filter(option => typeof option?.title === 'string') : [];
    showMatches(matches);
    if (matches.length) $('lookup-status').textContent = 'Hay varias coincidencias. Elige la película o serie correcta.';
    else sayLookupResult(item);
  } catch {
    if (lookupRequest === active) $('lookup-status').textContent = 'Modo local: rellena los datos y guarda el enlace manualmente.';
  } finally {
    if (lookupRequest === active) {
      lookupRequest = undefined;
      $('lookup-button').disabled = !webUrl($('url').value);
    }
  }
}

function lookupAfterUrlChange() {
  for (const [field, previous] of guess) {
    if ($(field).value === previous) $(field).value = field === 'type' ? 'other' : '';
  }
  resetLookup();
  const url = webUrl($('url').value);
  $('lookup-button').disabled = !url;
  if (url && url !== editingUrl) lookupTimer = window.setTimeout(autoFillDetails, 650);
}

function saveItem(event) {
  event.preventDefault();
  const form = Object.fromEntries(new FormData(event.currentTarget));
  const entry = normalizeEntry(form);
  if (!entry) return error('item-error', 'Escribe un enlace que empiece por https:// o http://.');
  if (form.image.trim() && !entry.image) return error('item-error', 'Escribe un enlace de imagen válido.');
  const current = readEntries();
  const existing = current.find(({ url }) => url === entry.url && url !== editingUrl);
  if (existing) return error('item-error', 'Este enlace ya está guardado. Puedes editarlo desde la colección.');
  if (editingUrl && !current.some(({ url }) => url === editingUrl)) {
    return error('item-error', 'El enlace se eliminó en otra pestaña. Cierra esta ficha para ver la colección.');
  }
  const next = editingUrl ? current.map((item) => item.url === editingUrl ? entry : item) : [entry, ...current];
  try {
    saveEntries(next);
    itemDialog.close();
    report('Enlace guardado.');
  } catch {
    error('item-error', 'El navegador no pudo guardar el enlace. Comprueba que permita guardar datos para esta página.');
  }
}

function deleteItem() {
  if (!editingUrl || !window.confirm('¿Eliminar este enlace de la cartelera?')) return;
  try {
    saveEntries(readEntries().filter(({ url }) => url !== editingUrl));
    itemDialog.close();
    report('Enlace eliminado.');
  } catch {
    error('item-error', 'No se pudo eliminar el enlace.');
  }
}

function bookmarkFolder(anchor) {
  const folders = [];
  for (let list = anchor.closest('dl'); list; list = list.parentElement?.closest('dl')) {
    const sibling = list.previousElementSibling;
    const heading = sibling?.matches('h3') ? sibling : sibling?.querySelector(':scope > h3');
    const enclosingHeading = list.parentElement?.querySelector(':scope > h3');
    const folder = cleanText((heading || enclosingHeading)?.textContent, 150);
    if (folder) folders.unshift(folder);
  }
  return folders.join(' / ');
}

function parseBookmarks(content) {
  const template = document.createElement('template');
  template.innerHTML = content;
  return [...template.content.querySelectorAll('a[href]')].map((anchor) => ({
    url: anchor.getAttribute('href'),
    title: anchor.textContent,
    folder: bookmarkFolder(anchor)
  }));
}

function parsePastedUrls(value) {
  return value.split(/\r?\n/).map((line) => {
    const parts = line.trim().match(/^(.*?)\s+(https?:\/\/\S+)$/i);
    if (parts) return { title: parts[1], url: parts[2] };
    return { url: line.trim() };
  });
}

function visibleCandidates() {
  const folder = $('folder').value;
  return candidates.filter((entry) => !folder || entry.folder === folder || entry.folder.startsWith(`${folder} / `));
}

function updateSelection() {
  const visible = visibleCandidates();
  const all = $('select-all');
  const visibleSelected = visible.filter(({ key }) => selected.has(key)).length;
  all.checked = Boolean(visible.length) && visibleSelected === visible.length;
  all.indeterminate = visibleSelected > 0 && visibleSelected < visible.length;
  const count = new Set(candidates.filter(({ key }) => selected.has(key)).map(({ url }) => url)).size;
  $('selection-count').textContent = `${count} ${count === 1 ? 'enlace seleccionado' : 'enlaces seleccionados'}`;
  $('save-import').disabled = !count;
}

function renderImportList() {
  const list = $('import-list');
  const fragment = document.createDocumentFragment();
  for (const entry of visibleCandidates()) {
    const label = document.createElement('label');
    label.className = 'checkbox';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = selected.has(entry.key);
    check.addEventListener('change', () => {
      if (check.checked) selected.add(entry.key);
      else selected.delete(entry.key);
      updateSelection();
    });
    const text = document.createElement('span');
    text.textContent = entry.title;
    const source = document.createElement('small');
    source.textContent = entry.folder ? `${sourceName(entry.url)} · ${entry.folder}` : sourceName(entry.url);
    text.append(source);
    label.append(check, text);
    fragment.append(label);
  }
  list.replaceChildren(fragment);
  updateSelection();
}

function reviewImport(rawEntries, preselect) {
  const known = new Set(readEntries().map(({ url }) => url));
  const seen = new Set();
  candidates = [];
  for (const raw of rawEntries) {
    const entry = normalizeEntry(raw);
    if (!entry || known.has(entry.url)) continue;
    const folder = cleanText(raw.folder, 600);
    const groupKey = JSON.stringify([folder, entry.url]);
    if (seen.has(groupKey)) continue;
    seen.add(groupKey);
    candidates.push({ ...entry, folder, key: candidates.length });
  }
  selected = new Set(preselect ? candidates.map(({ key }) => key) : []);
  const folders = new Set();
  for (const { folder } of candidates) {
    const names = folder ? folder.split(' / ') : [];
    for (let depth = 1; depth <= names.length; depth += 1) folders.add(names.slice(0, depth).join(' / '));
  }
  $('folder').replaceChildren(new Option('Todas las carpetas', ''), ...[...folders].sort((a, b) => a.localeCompare(b, 'es')).map((folder) => new Option(folder, folder)));
  $('folder').parentElement.hidden = !folders.size;
  $('import-review').hidden = !candidates.length;
  $('export-guide').open = false;
  error('import-error', candidates.length ? '' : 'No se encontraron enlaces nuevos. Comprueba el archivo o los enlaces pegados.');
  renderImportList();
}

async function readImportFile(event) {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  $('import-review').hidden = true;
  error('import-error');
  if (file.size > 8 * 1024 * 1024) return error('import-error', 'El archivo supera los 8 MB. Prueba con un archivo más pequeño.');
  try {
    const content = await file.text();
    if (/\.json$/i.test(file.name)) {
      const data = JSON.parse(content);
      if (data?.version !== 1 || !Array.isArray(data.links)) throw new Error('Formato desconocido');
      reviewImport(data.links, true);
    } else {
      reviewImport(parseBookmarks(content), false);
    }
  } catch {
    error('import-error', 'No se pudo leer el archivo. Elige un HTML de marcadores o una copia JSON de Mi cartelera.');
  }
}

function saveImport() {
  const additions = normalizeList(candidates.filter(({ key }) => selected.has(key)));
  const current = readEntries();
  const known = new Set(current.map(({ url }) => url));
  const fresh = additions.filter(({ url }) => !known.has(url));
  try {
    saveEntries([...fresh, ...current]);
    importDialog.close();
    report(fresh.length === 1 ? 'Se guardó 1 enlace.' : `Se guardaron ${fresh.length} enlaces.`);
  } catch {
    error('import-error', 'El navegador no pudo guardar la selección.');
  }
}

function downloadBackup() {
  const backup = new Blob([JSON.stringify({ version: 1, links: readEntries() }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(backup);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'mi-cartelera.json';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 3000);
}

function captureFromPage(destination) {
  const meta = (...keys) => {
    for (const key of keys) {
      const value = document.querySelector(`meta[property="${key}"], meta[name="${key}"]`)?.content?.trim();
      if (value) return value;
    }
    return '';
  };
  const metadata = {
    url: location.href.slice(0, 4096),
    title: (meta('og:title', 'twitter:title') || document.title).slice(0, 200),
    description: meta('og:description', 'description', 'twitter:description').slice(0, 800),
    type: { 'video.movie': 'movie', 'video.tv_show': 'series', 'video.episode': 'series' }[meta('og:type')] || 'other'
  };
  const image = meta('og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src');
  if (image) {
    try { metadata.image = new URL(image, document.baseURI).href.slice(0, 4096); } catch { /* Invalid image metadata. */ }
  }
  window.open(`${destination}#guardar=${encodeURIComponent(JSON.stringify(metadata))}`, '_blank', 'noopener,noreferrer');
}

function receiveCapture() {
  if (!location.hash.startsWith('#guardar=')) return;
  const fragment = location.hash.slice(9);
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const entry = normalizeEntry(JSON.parse(decodeURIComponent(fragment)));
    if (!entry) return report('No se pudo leer el enlace de la pestaña.');
    const existing = entries.find(({ url }) => url === entry.url);
    if (existing) {
      showItem({ ...existing, description: existing.description || entry.description, image: existing.image || entry.image }, existing.url);
    } else {
      showItem(entry);
    }
  } catch {
    report('No se pudo leer la ficha de la pestaña.');
  }
}

$('add-button').addEventListener('click', () => showItem());
$('import-button').addEventListener('click', () => {
  $('paste-form').reset();
  $('import-review').hidden = true;
  $('export-guide').open = false;
  error('import-error');
  importDialog.showModal();
});
$('capture-button').addEventListener('click', () => captureDialog.showModal());
$('export-button').addEventListener('click', downloadBackup);
$('item-form').addEventListener('submit', saveItem);
itemDialog.addEventListener('close', resetLookup);
$('url').addEventListener('input', lookupAfterUrlChange);
$('lookup-button').addEventListener('click', autoFillDetails);
$('delete-button').addEventListener('click', deleteItem);
$('search').addEventListener('input', render);
$('filters').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-type]');
  if (!button) return;
  currentType = button.dataset.type;
  for (const filter of $('filters').querySelectorAll('button')) filter.setAttribute('aria-pressed', String(filter === button));
  render();
});
for (const button of document.querySelectorAll('button[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}
$('paste-form').addEventListener('submit', (event) => {
  event.preventDefault();
  reviewImport(parsePastedUrls($('urls').value), true);
});
$('choose-file').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', readImportFile);
$('folder').addEventListener('change', renderImportList);
$('select-all').addEventListener('change', (event) => {
  for (const { key } of visibleCandidates()) {
    if (event.target.checked) selected.add(key);
    else selected.delete(key);
  }
  renderImportList();
});
$('save-import').addEventListener('click', saveImport);
const destination = new URL('.', location.href).href;
$('bookmarklet').href = `javascript:void(${encodeURIComponent(`(${captureFromPage.toString()})(${JSON.stringify(destination)})`)})`;
$('bookmarklet').addEventListener('click', (event) => {
  event.preventDefault();
  report('Arrastra el botón «Guardar en Mi cartelera» a la barra de marcadores.');
});
window.addEventListener('storage', (event) => {
  if (event.key === storageKey || event.key === null) {
    entries = readEntries();
    render();
  }
});
window.addEventListener('hashchange', receiveCapture);
render();
receiveCapture();
