/**
 * Recipe Box — a Google Apps Script web app.
 *
 * Paste a recipe link -> the app downloads the page, pulls out the recipe,
 * lets you tweak it, then saves it as a Google Doc into
 *   <your shared folder>/<Category>/<Recipe name>
 * and records it in a "Recipe Index" spreadsheet in the same folder.
 */

var INDEX_NAME = 'Recipe Index';
var INDEX_HEADERS = ['Doc ID', 'Title', 'Category', 'Cuisine', 'Total Time', 'Servings',
  'Image', 'Source URL', 'Doc URL', 'Added', 'Keywords', 'Ingredients', 'JSON'];
var DEFAULT_CATEGORIES = ['Breakfast', 'Mains', 'Sides', 'Soups & Salads', 'Desserts',
  'Baking', 'Snacks & Apps', 'Drinks', 'Sauces', 'Other'];
var SEP = ' › '; // separates a folder from its subfolder in category names
var ARCHIVE = '_Originals'; // where old PDFs/photos go once they're turned into Docs

// ---------------------------------------------------------------- web app

// The app's screen lives on GitHub Pages (docs/index.html). It sends each request here
// as a POST: { fn: 'getAppState', args: [...], key: '<passcode>' }. This script runs as
// its owner and can change files in the recipe folder, so every request must carry the
// passcode saved in Project Settings > Script properties as APP_PASSCODE.

/** The only functions the app may call. Anything else is refused. */
var API = {
  getAppState: getAppState, setFolder: setFolder,
  importRecipe: importRecipe, importPhotos: importPhotos,
  saveRecipe: saveRecipe, updateRecipe: updateRecipe, getRecipe: getRecipe,
  changeCategory: changeCategory, deleteRecipe: deleteRecipe,
  setMark: setMark, getSharePdf: getSharePdf,
  getCategoryTree: getCategoryTree, renameCategory: renameCategory,
  scanDrive: scanDrive, importRecipeRows: importRecipeRows, convertOriginals: convertOriginals,
  getWeissman: getWeissman, setWeissmanMark: setWeissmanMark
};
var MAX_BAD_KEYS = 10;        // wrong passcodes allowed...
var BAD_KEY_WINDOW = 15 * 60; // ...per 15 minutes, before requests are refused for a while

/** Opening the /exec link in a browser just says the server is up. */
function doGet() {
  return ContentService.createTextOutput(
    'Recipe Box server is running. Open the app from its GitHub Pages address.');
}

function doPost(e) {
  var out;
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    checkKey_(req.key);
    if (!Object.prototype.hasOwnProperty.call(API, req.fn)) throw new Error('Unknown request.');
    out = { ok: true, data: API[req.fn].apply(null, Array.isArray(req.args) ? req.args : []) };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err).replace(/^Exception:\s*/, '') };
    if (err && err.code) out.code = err.code;
  }
  return ContentService.createTextOutput(JSON.stringify(out))
    .setMimeType(ContentService.MimeType.JSON);
}

/** Throws unless key matches the APP_PASSCODE script property. */
function checkKey_(key) {
  var want = PropertiesService.getScriptProperties().getProperty('APP_PASSCODE');
  if (!want || String(want).trim().length < 6) {
    throw keyError_('SETUP', 'The server has no passcode yet. In Apps Script, open Project Settings > ' +
      'Script properties and add APP_PASSCODE (at least 6 characters).');
  }
  var cache = CacheService.getScriptCache();
  var bad = Number(cache.get('badKeys') || 0);
  if (bad >= MAX_BAD_KEYS) {
    throw keyError_('LOCKED', 'Too many wrong passcodes. Wait 15 minutes and try again.');
  }
  if (typeof key !== 'string' || key !== String(want).trim()) {
    cache.put('badKeys', String(bad + 1), BAD_KEY_WINDOW);
    throw keyError_('KEY', key ? 'Wrong passcode.' : 'Passcode needed.');
  }
}

function keyError_(code, message) {
  var err = new Error(message);
  err.code = code;
  return err;
}

/** Everything the app needs on load. */
function getAppState() {
  var folder = getRootFolder_();
  return {
    folderName: folder ? folder.getName() : null,
    folderUrl: folder ? folder.getUrl() : null,
    categories: folder ? getCategories_(folder) : DEFAULT_CATEGORIES,
    recipes: folder ? listRecipes_() : [],
    jwFavorites: folder ? jwFavorites_() : []
  };
}

/** Accepts a Drive folder link or ID and remembers it. */
function setFolder(linkOrId) {
  var m = String(linkOrId).match(/[-\w]{25,}/);
  if (!m) throw new Error('That does not look like a Google Drive folder link.');
  var folder;
  try { folder = DriveApp.getFolderById(m[0]); }
  catch (err) { throw new Error('Could not open that folder. Make sure this Google account can edit it.'); }
  var props = PropertiesService.getScriptProperties();
  props.setProperty('FOLDER_ID', folder.getId());
  props.deleteProperty('INDEX_ID');
  return getAppState();
}

// ---------------------------------------------------------------- import

/** Downloads a page and returns a recipe object for the editor. */
function importRecipe(url, categoryHint) {
  url = String(url || '').trim();
  var found = url.match(/https?:\/\/\S+/);
  if (!found) throw new Error('Paste a link that starts with http:// or https://');
  url = found[0];

  var existing = findRowBySource_(url);
  var resp = fetchPage_(url);
  var code = resp.getResponseCode();
  if (code >= 400) throw new Error('The website refused the download (error ' + code + '). You can still type the recipe in by hand.');

  var recipe = parseRecipeHtml(resp.getContentText(), url);
  if (!recipe.siteCategory && categoryHint) recipe.siteCategory = clean(categoryHint);
  var folder = getRootFolder_();
  recipe.category = guessCategory(recipe, folder ? getCategories_(folder) : DEFAULT_CATEGORIES);
  recipe.duplicateOf = existing ? existing.title : null;
  return recipe;
}

function fetchPage_(url) {
  return UrlFetchApp.fetch(url, {
    muteHttpExceptions: true,
    followRedirects: true,
    headers: {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });
}

// ---------------------------------------------------------------- import from photos

var UPLOADS = '_Uploads'; // photos waiting to be saved; "_" keeps it out of categories

/**
 * Reads recipe photos with Google Drive's free text recognition and returns a
 * recipe for the editor. photos = [{ base64, mime }], in page order. The photos
 * are kept in "_Uploads" until the recipe is saved (then moved to "_Originals").
 */
function importPhotos(photos) {
  if (!photos || !photos.length) throw new Error('Pick a photo first.');
  var root = requireRoot_();
  var uploads = getOrCreateSubfolder_(root, UPLOADS);
  // Clear out photos from imports that were never saved.
  var cutoff = Date.now() - 2 * 864e5, old = uploads.getFiles();
  while (old.hasNext()) { var o = old.next(); if (o.getDateCreated().getTime() < cutoff) { try { o.setTrashed(true); } catch (e) {} } }

  var texts = [], photoIds = [];
  photos.forEach(function (p, i) {
    var blob = Utilities.newBlob(Utilities.base64Decode(p.base64), p.mime || 'image/jpeg', 'Recipe photo ' + (i + 1) + '.jpg');
    var file = uploads.createFile(blob);
    photoIds.push(file.getId());
    texts.push(ocrImage_(blob));
  });
  var text = texts.join('\n\n');
  if (!text.replace(/\s/g, '')) throw new Error('Couldn’t find any text in that photo. Try a sharper, well-lit photo taken straight on.');

  var r = parseRecipeText(text);
  r.photoIds = photoIds;
  r.scannedText = text; // shown in the editor in case the sorting needs fixing
  r.category = guessCategory(r, getCategories_(root));
  return r;
}

/** Google Drive's text recognition: upload as a Google Doc with OCR, read the text, delete it. */
function ocrImage_(blob) {
  var boundary = 'recipebox' + Date.now();
  var meta = JSON.stringify({ name: 'Recipe photo text (temporary)', mimeType: 'application/vnd.google-apps.document' });
  var head = Utilities.newBlob('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta +
    '\r\n--' + boundary + '\r\nContent-Type: ' + blob.getContentType() + '\r\n\r\n').getBytes();
  var tail = Utilities.newBlob('\r\n--' + boundary + '--\r\n').getBytes();
  var resp = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&ocrLanguage=en&fields=id', {
    method: 'post',
    contentType: 'multipart/related; boundary=' + boundary,
    payload: head.concat(blob.getBytes()).concat(tail),
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  if (resp.getResponseCode() >= 300) {
    throw new Error('Google couldn’t read that photo (error ' + resp.getResponseCode() + '). Try again, or a smaller photo.');
  }
  var id = JSON.parse(resp.getContentText()).id;
  try { return DocumentApp.openById(id).getBody().getText(); }
  finally { try { DriveApp.getFileById(id).setTrashed(true); } catch (e) {} }
}

// ---- pure parsing helpers (no Apps Script services; testable in a browser)

/**
 * Sorts scanned recipe text into title / servings / times / ingredients / steps / notes.
 * Uses headings like "Ingredients" and "Directions" when the page has them, and
 * otherwise guesses line by line (amounts → ingredients, sentences → steps).
 */
function parseRecipeText(text) {
  var r = { title: '', description: '', image: '', servings: '', prepTime: '', cookTime: '', totalTime: '',
    ingredients: [], instructions: [], siteCategory: '', cuisine: '', keywords: '', author: '', notes: '',
    sourceUrl: '', found: false };
  var FRAC = '½⅓⅔¼¾⅛⅜⅝⅞';
  var lines = String(text).replace(/\r/g, '').split('\n')
    .map(function (l) { return l.replace(/[​﻿]/g, '').replace(/\s+/g, ' ').trim(); });

  var H_ING = /^(ingredients?|what you('|’)?ll need|you('|’)?ll need|you will need|shopping list)\s*:?$/i;
  var H_STEP = /^(instructions?|directions?|method|preparation|steps?|how to make( it)?|procedure)\s*:?$/i;
  var H_NOTE = /^(notes?|tips?|cook('|’)?s notes?|recipe notes?)\s*:?$/i;
  var AMOUNT = new RegExp('^([\\d' + FRAC + ']|a |an |one |two |three |four |pinch|dash|handful|half|juice of|zest of|salt|pepper)', 'i');
  var UNIT = /\b(cups?|c\.|tbsps?|tablespoons?|tsps?|teaspoons?|oz|ounces?|lbs?|pounds?|grams?|g|kg|ml|l|liters?|cloves?|cans?|sticks?|pinch|dash|slices?|large|small|medium|packages?|pkg|quarts?|pints?)\b/i;
  var BULLET = /^([•·▪▢□○●◦*–—-]|\(\s?\)|\[\s?\])\s*/;
  var STEPNUM = /^(step\s*)?(\d{1,2})\s*[.):]\s+|^step\s*(\d{1,2})\s*$/i;

  // Servings and times can be anywhere (each on one line).
  var all = lines.join('\n');
  var m, TIME = '(\\d[^\\n]{0,24}?(?:min(?:ute)?s?|hours?|hrs?))';
  if ((m = all.match(/\b(?:serves|servings|yield|yields|makes)[ \t]*:?[ \t]*([^\n]{1,30})/i)) && /\d|one|two|four|six|eight/i.test(m[1])) r.servings = m[1].replace(/[.;]+$/, '').trim();
  else if ((m = all.match(/(?:^|\n)[ \t]*(\d+(?:[ \t]*(?:-|–|to)[ \t]*\d+)?)[ \t]*(servings|people|portions)\b/i))) r.servings = m[1] + ' ' + m[2].toLowerCase();
  if ((m = all.match(new RegExp('\\bprep(?:aration)?(?:[ \\t]*time)?[ \\t]*:?[ \\t]*' + TIME, 'i')))) r.prepTime = m[1].trim();
  if ((m = all.match(new RegExp('\\bcook(?:ing)?(?:[ \\t]*time)?[ \\t]*:?[ \\t]*' + TIME, 'i')))) r.cookTime = m[1].trim();
  if ((m = all.match(new RegExp('\\btotal(?:[ \\t]*time)?[ \\t]*:?[ \\t]*' + TIME, 'i')))) r.totalTime = m[1].trim();
  var META = /^(serves|servings|yields?|makes|prep|cook|total|active|inactive)\b.*\d|^\d+(\s*(-|–|to)\s*\d+)?\s*(servings|people|portions)\b/i;

  function looksIng(s) {
    var b = s.replace(BULLET, '');
    return AMOUNT.test(b) && (UNIT.test(b) || b.length < 45) && !/\.\s*$/.test(b) && !META.test(b);
  }

  // Title: the first real line that isn't a heading, amount or info line. A title
  // set in capitals often wraps onto a second line ("SKILLET CHICKEN / WITH LEMON").
  var startAt = 0;
  for (var t = 0; t < lines.length; t++) {
    var L = lines[t];
    if (!L) continue;
    if (H_ING.test(L) || H_STEP.test(L) || META.test(L) || AMOUNT.test(L.replace(BULLET, '')) || L.length > 70) break;
    var title = L, j = t + 1;
    while (j < lines.length && lines[j] && lines[j].length < 40 && !looksIng(lines[j]) && !META.test(lines[j]) &&
           !H_ING.test(lines[j]) && !H_STEP.test(lines[j]) &&
           ((L === L.toUpperCase() && lines[j] === lines[j].toUpperCase()) || /^(with|and|&|plus|in|on)\b/i.test(lines[j]))) {
      title += ' ' + lines[j]; j++;
    }
    if (title === title.toUpperCase() && /[A-Z]/.test(title)) {
      title = title.toLowerCase().replace(/(^|[\s(\-–])([a-z])/g, function (a, p, ch) { return p + ch.toUpperCase(); })
        .replace(/\s(With|And|Or|Of|The|A|An|In|On|For|To)\b/g, function (w) { return w.toLowerCase(); });
    }
    r.title = title.replace(/[:.]+$/, '');
    startAt = j;
    break;
  }

  // If the steps are numbered, a new step starts only at the next number;
  // otherwise at a blank line or after a finished sentence.
  var numberedCount = 0;
  for (var c = startAt; c < lines.length; c++) {
    if (/^(step\s*)?\d{1,2}\s*[.)]\s+[A-Za-z]/i.test(lines[c].replace(BULLET, '')) || /^step\s*\d{1,2}\s*:?$/i.test(lines[c])) numberedCount++;
  }
  var numberedMode = numberedCount >= 2;

  // Walk the lines, using headings when present.
  var section = null, desc = [];
  var ing = [], steps = [], notes = [];
  var blankBefore = false, forceNew = false;
  for (var i = startAt; i < lines.length; i++) {
    var line = lines[i];
    if (!line) { blankBefore = true; continue; }
    if (H_ING.test(line)) { section = 'ing'; blankBefore = false; continue; }
    if (H_STEP.test(line)) { section = 'step'; blankBefore = false; forceNew = true; continue; }
    if (H_NOTE.test(line)) { section = 'note'; blankBefore = false; continue; }
    if (META.test(line) && line.length < 60) { blankBefore = false; continue; }

    var bare = line.replace(BULLET, '');
    var sub = /^[A-Z][^.!?]{1,40}:$/.test(bare) || /^for the [^.]{1,40}:?$/i.test(bare); // "For the sauce:"
    if (!sub && section !== 'step' && bare.length < 30 && !/[\d.]/.test(bare) && bare.split(' ').length <= 4 &&
        /^[A-Z]/.test(bare) && !BULLET.test(line) && !looksIng(bare)) {
      // A short label like "Cake" or "Glaze" sitting right above ingredients.
      var after = '';
      for (var a = i + 1; a < lines.length && !after; a++) after = lines[a];
      sub = looksIng(after);
    }
    var numbered = STEPNUM.test(bare);
    var isIng = looksIng(bare);

    var where = section;
    if (sub && section !== 'step' && section !== 'note') {
      // A section label goes with what follows it: ingredients or steps.
      var next = '';
      for (var q = i + 1; q < lines.length && !next; q++) next = lines[q];
      where = looksIng(next) ? 'ing' : (section || (ing.length ? 'step' : 'ing'));
    } else if (!where || (section === 'ing' && numbered && !isIng)) {
      // No headings: amounts are ingredients; before any ingredients, prose is the intro.
      where = numbered ? 'step' : isIng ? 'ing' : !ing.length && !steps.length ? 'desc' : 'step';
    }

    if (sub) {
      var head = '# ' + bare.replace(/:$/, '').replace(/^for the /i, function (s) { return s.charAt(0).toUpperCase() + s.slice(1); });
      (where === 'step' ? steps : where === 'note' ? notes : ing).push(head);
      forceNew = true; blankBefore = false;
      continue;
    }
    if (where === 'ing') {
      // A wrapped ingredient line ("finely chopped") continues the one before it.
      var prevIng = ing[ing.length - 1];
      if (prevIng && prevIng.charAt(0) !== '#' && !blankBefore && /^[a-z(]/.test(bare) && !AMOUNT.test(bare)) ing[ing.length - 1] += ' ' + bare;
      else ing.push(bare);
    } else if (where === 'step') {
      var s = bare.replace(STEPNUM, '').trim();
      if (!s) { forceNew = true; blankBefore = false; continue; } // a lone "Step 2" heading
      var prev = steps[steps.length - 1];
      var startNew = numbered || forceNew || !prev || prev.charAt(0) === '#' ||
        (!numberedMode && (blankBefore || (/[.!?)]\s*$/.test(prev) && /^[A-Z]/.test(s))));
      if (startNew) steps.push(s); else steps[steps.length - 1] = prev + ' ' + s;
      forceNew = false;
    } else if (where === 'note') {
      notes.push(bare);
    } else {
      desc.push(bare);
    }
    blankBefore = false;
  }
  r.ingredients = ing;
  r.instructions = steps.map(function (s) { return s.replace(/\s+/g, ' ').trim(); }).filter(String);
  r.notes = notes.join('\n');
  r.description = desc.join(' ').slice(0, 400);
  r.found = !!(r.ingredients.length || r.instructions.length);
  return r;
}

function parseRecipeHtml(html, url) {
  var data = findRecipeJsonLd(html);
  var r = {
    title: '', description: '', image: '', servings: '', prepTime: '', cookTime: '',
    totalTime: '', ingredients: [], instructions: [], siteCategory: '', cuisine: '',
    keywords: '', author: '', notes: '', sourceUrl: url, found: !!data
  };
  if (data) {
    r.title = clean(data.name);
    r.description = clean(data.description);
    r.image = pickImage(data.image);
    r.servings = clean(Array.isArray(data.recipeYield) ? data.recipeYield[0] : data.recipeYield);
    r.prepTime = formatDuration(data.prepTime);
    r.cookTime = formatDuration(data.cookTime);
    r.totalTime = formatDuration(data.totalTime);
    r.ingredients = toArray(data.recipeIngredient || data.ingredients).map(clean).filter(String);
    r.instructions = flattenInstructions(data.recipeInstructions);
    r.siteCategory = toArray(data.recipeCategory).map(clean).join(', ');
    r.cuisine = toArray(data.recipeCuisine).map(clean).join(', ');
    r.keywords = toArray(data.keywords).map(clean).join(', ');
    r.author = toArray(data.author).map(function (a) { return clean(a && a.name ? a.name : a); }).join(', ');
  }
  // Some sites (e.g. joshuaweissman.com) leave ingredients/steps out of their recipe
  // data and only show them on the page — read them from the page's lists instead.
  if (!r.ingredients.length) r.ingredients = richList(html, /ingredients?-list/);
  if (!r.instructions.length) r.instructions = richList(html, /(directions|instructions|method|steps)-list/);
  if (!r.found && (r.ingredients.length || r.instructions.length)) r.found = true;
  if (!r.title) r.title = clean(metaContent(html, 'og:title') || (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
  if (!r.image) r.image = metaContent(html, 'og:image') || '';
  if (!r.description) r.description = clean(metaContent(html, 'og:description'));
  return r;
}

function findRecipeJsonLd(html) {
  var re = /<script[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi, m;
  while ((m = re.exec(html))) {
    var json;
    try { json = JSON.parse(m[1].trim()); }
    catch (e) {
      try { json = JSON.parse(m[1].trim().replace(/[\u0000-\u001f]+/g, ' ')); } catch (e2) { continue; }
    }
    var hit = searchForRecipe(json, 0);
    if (hit) return hit;
  }
  return null;
}

/**
 * Reads a rich-text block (found by its class name) into lines. Bold-only
 * paragraphs and headings ("Bolognese:") become "# Section" lines.
 */
function richList(html, classRe) {
  var open = /<(article|div|section|ul|ol)\b[^>]*class="([^"]*)"[^>]*>/gi, m, out = [];
  while ((m = open.exec(html))) {
    if (!classRe.test(m[2])) continue;
    var tag = m[1].toLowerCase(), start = open.lastIndex;
    var end = html.indexOf('</' + tag + '>', start);
    var block = html.slice(start, end < 0 ? start + 20000 : end);
    var tok = /<(p|li|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi, t;
    while ((t = tok.exec(block))) {
      var inner = t[2].replace(/&nbsp;| /g, ' ').trim();
      var text = clean(inner);
      if (!text) continue;
      var head = /^h/i.test(t[1]) || /^<(strong|b)\b[^>]*>[\s\S]*<\/(strong|b)>$/i.test(inner);
      if (head) {
        text = text.replace(/:\s*$/, '');
        if (/^(ingredients|directions|instructions|method|steps)$/i.test(text)) continue; // just repeats the list's name
      }
      out.push(head ? '# ' + text : text);
    }
    if (out.length) break;
  }
  return out;
}

function searchForRecipe(node, depth) {
  if (!node || typeof node !== 'object' || depth > 6) return null;
  if (Array.isArray(node)) {
    for (var i = 0; i < node.length; i++) {
      var h = searchForRecipe(node[i], depth + 1);
      if (h) return h;
    }
    return null;
  }
  var type = toArray(node['@type']).join(' ');
  if (/\bRecipe\b/.test(type)) return node;
  var keys = ['@graph', 'mainEntity', 'mainEntityOfPage', 'itemListElement', 'item'];
  for (var k = 0; k < keys.length; k++) {
    var found = searchForRecipe(node[keys[k]], depth + 1);
    if (found) return found;
  }
  return null;
}

/** Returns a list of steps; section titles are prefixed with "# ". */
function flattenInstructions(ins) {
  var out = [];
  (function walk(x) {
    if (!x) return;
    if (typeof x === 'string') {
      var s = clean(x);
      if (!s) return;
      // Some sites jam every step into one string separated by newlines or <li>s.
      var parts = String(x).split(/<\/li>|<br\s*\/?>|\n+/i).map(clean).filter(String);
      if (parts.length > 1) out.push.apply(out, parts); else out.push(s);
      return;
    }
    if (Array.isArray(x)) { x.forEach(walk); return; }
    var type = toArray(x['@type']).join(' ');
    if (/HowToSection/.test(type) || (x.itemListElement && !x.text)) {
      if (x.name) out.push('# ' + clean(x.name));
      walk(x.itemListElement);
      return;
    }
    walk(x.text || x.name || '');
  })(ins);
  return out;
}

function pickImage(img) {
  if (!img) return '';
  if (typeof img === 'string') return img;
  if (Array.isArray(img)) {
    // Prefer the largest listed size if objects carry widths.
    var best = img[0];
    img.forEach(function (i) { if (i && i.width && (!best.width || +i.width > +best.width)) best = i; });
    return pickImage(best);
  }
  return img.url || img.contentUrl || img['@id'] || '';
}

function formatDuration(iso) {
  if (!iso) return '';
  var m = String(iso).match(/P(?:(\d+)D)?T?(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?/i);
  if (!m || (!m[1] && !m[2] && !m[3])) return clean(iso);
  var mins = (+(m[1] || 0)) * 1440 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
  mins = Math.round(mins);
  if (!mins) return '';
  var h = Math.floor(mins / 60), mm = mins % 60;
  return (h ? h + ' hr' + (mm ? ' ' : '') : '') + (mm ? mm + ' min' : '');
}

/** Picks one of YOUR folders: [what the recipe looks like, what the folder is called]. */
function guessCategory(r, categories) {
  var site = (r.siteCategory || '').toLowerCase();
  var lower = categories.map(function (c) { return c.toLowerCase(); });
  var leaf = lower.map(function (c) { return c.split(SEP.trim()).pop().trim(); });
  // 1. The site's own category is exactly one of your folder names.
  var siteCats = site.split(/\s*,\s*/).filter(String);
  for (var i = 0; i < categories.length; i++) {
    if (siteCats.indexOf(leaf[i]) >= 0) return categories[i];
  }
  // 2. Keyword rules: recipe text -> first folder whose name matches.
  var rules = [
    [/breakfast|brunch|pancake|waffle|oatmeal|granola|omelet|french toast|dutch baby/, /breakfast|brunch/],
    [/drink|cocktail|beverage|smoothie|lemonade|martini|margarita|hot chocolate|latte/, /drink|beverage|cocktail/],
    [/cookie|brownie|blondie|\bbars?\b|lemonies/, /cookie|brownie|\bbar/],
    [/cheesecake|cake|cupcake/, /cake/],
    [/\bpie\b|tart|pastr|eclair|cobbler|\bcrisp\b|crumble|gelato|ice cream|pudding|cream puff|tiramisu|mousse|churro|donut|doughnut|croissant/, /pie|pastr/],
    [/dessert|sweet|candy|fudge|frosting/, /dessert|sweet/],
    [/bread|biscuit|scone|\broll|loaf|focaccia|dough|pretzel|muffin|bagel/, /bread|dough/],
    [/bread|biscuit|scone|\broll|loaf|focaccia|dough|pretzel|muffin|bagel/, /bak/],
    [/pasta|spaghetti|penne|fettuccine|gnocchi|ravioli|noodle|ramen|mac and cheese|macaroni|lasagna|linguine|cavatappi|orzo/, /pasta|noodle/],
    [/soup|stew|chowder|bisque|salad/, /soup|salad/],
    [/sauce|dressing|condiment|marinade|gravy|pesto|salsa|seasoning|pickled|aioli|mayo|ketchup/, /sauce/],
    [/appetizer|snack|starter|\bdip\b|finger food/, /snack|app/],
    [/side|potato|vegetable|brussels|rice\b/, /side/],
    [/main|dinner|entr[eé]e|lunch|supper|chicken|pork|beef|steak|shrimp|fish|salmon|lobster|taco|chili|burrito/, /dinner|main|meat|entr/]
  ];
  // The title is more specific ("cookies") than a site's label ("Dessert"), so check it first.
  var texts = [(r.title + ' ' + (r.keywords || '')).toLowerCase(), site];
  for (var t = 0; t < texts.length; t++) {
    if (!texts[t]) continue;
    for (var j = 0; j < rules.length; j++) {
      if (!rules[j][0].test(texts[t])) continue;
      for (var k = 0; k < lower.length; k++) if (rules[j][1].test(lower[k])) return categories[k];
    }
  }
  for (var m = 0; m < lower.length; m++) if (/dinner|main/.test(lower[m])) return categories[m];
  return categories[0] || 'Other';
}

function metaContent(html, prop) {
  var re = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*>', 'i');
  var tag = (html.match(re) || [])[0];
  if (!tag) return '';
  return decodeEntities((tag.match(/content=["']([^"']*)["']/i) || [])[1] || '');
}

function toArray(x) { return x == null ? [] : (Array.isArray(x) ? x : [x]); }

function clean(s) {
  if (s == null) return '';
  return decodeEntities(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function decodeEntities(s) {
  var named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
    frac12: '½', frac14: '¼', frac34: '¾', deg: '°', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
    hellip: '…', eacute: 'é', egrave: 'è', ntilde: 'ñ', uuml: 'ü', ouml: 'ö', auml: 'ä', times: '×' };
  // Run twice: some sites double-encode (&amp;#39;).
  for (var i = 0; i < 2; i++) {
    s = String(s).replace(/&(#x?[0-9a-f]+|[a-z]+\d*);/gi, function (all, code) {
      if (code[0] === '#') {
        var n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return isNaN(n) ? all : String.fromCodePoint(n);
      }
      return named.hasOwnProperty(code.toLowerCase()) ? named[code.toLowerCase()] : all;
    });
  }
  return s;
}

// ---------------------------------------------------------------- saving

/** Creates the Google Doc in <root>/<category>/ and adds a row to the index. */
function saveRecipe(r) {
  var root = requireRoot_();
  r.title = clean(r.title) || 'Untitled recipe';
  r.category = safeName_(r.category || 'Other');
  var folder = getOrCreateSubfolder_(root, r.category);

  // A recipe added from photos: the first photo becomes the Doc's picture, and
  // the photos are filed under "_Originals" (linked from the Doc), like old imports.
  var photos = (r.photoIds || []).map(function (id) {
    try { return DriveApp.getFileById(id); } catch (e) { return null; }
  }).filter(Boolean);
  delete r.photoIds; delete r.scannedText;
  if (photos.length) {
    r.originals = photos.map(function (f) { return { id: f.getId(), url: f.getUrl() }; });
    if (!r.image) r.image = thumbUrl_(photos[0]);
  }

  var doc = DocumentApp.create(r.title);
  writeDoc_(doc, r, photos.length ? photos[0].getBlob() : null);
  doc.saveAndClose();
  var file = DriveApp.getFileById(doc.getId());
  file.moveTo(folder);
  if (photos.length) {
    var archive = getOrCreateSubfolder_(root, ARCHIVE + SEP + r.category);
    photos.forEach(function (f, i) {
      f.setName(r.title + (photos.length > 1 ? ' (photo ' + (i + 1) + ')' : ' (photo)') + '.jpg');
      f.moveTo(archive);
    });
  }

  r.docId = doc.getId();
  r.docUrl = doc.getUrl();
  r.added = new Date().toISOString();

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { getIndexSheet_().appendRow(rowFor_(r)); }
  finally { lock.releaseLock(); }
  return summarize_(r);
}

/**
 * Saves edits to a saved recipe: rewrites its Google Doc (keeping its picture),
 * renames/moves the Doc if the title/category changed, and updates the index.
 * Favorites, tried marks, photos and the date added are kept.
 */
function updateRecipe(docId, fields) {
  var EDITABLE = ['title', 'category', 'servings', 'prepTime', 'cookTime', 'totalTime', 'cuisine',
    'ingredients', 'instructions', 'notes'];
  var root = requireRoot_();
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sheet = getIndexSheet_();
    var values = sheet.getDataRange().getValues(), row = -1;
    for (var i = 1; i < values.length; i++) if (values[i][0] === docId) { row = i + 1; break; }
    if (row < 0) throw new Error('Recipe not found — it may have been deleted.');
    var r = JSON.parse(values[row - 1][12]);
    var oldCategory = r.category;
    EDITABLE.forEach(function (k) { if (fields && k in fields) r[k] = fields[k]; });
    r.title = clean(r.title) || 'Untitled recipe';
    r.category = safeName_(r.category || 'Other');
    r.ingredients = (r.ingredients || []).map(String).filter(function (s) { return s.trim(); });
    r.instructions = (r.instructions || []).map(String).filter(function (s) { return s.trim(); });
    var folder = getOrCreateSubfolder_(root, r.category);

    if (r.original) {
      // Still just an original PDF/photo: give it a proper Doc now, like "Make Google Docs".
      var origIds = allFileIds_(r), mainFile = DriveApp.getFileById(origIds[0]);
      var blob = /^image\/(png|jpe?g|gif)/.test(mainFile.getMimeType()) ? mainFile.getBlob() : null;
      r.originals = origIds.map(function (id) { return { id: id, url: DriveApp.getFileById(id).getUrl() }; });
      var newDoc = DocumentApp.create(r.title);
      writeDoc_(newDoc, r, blob);
      newDoc.saveAndClose();
      DriveApp.getFileById(newDoc.getId()).moveTo(folder);
      var archive = getOrCreateSubfolder_(root, ARCHIVE + SEP + r.category);
      origIds.forEach(function (id) { DriveApp.getFileById(id).moveTo(archive); });
      r.docId = newDoc.getId();
      r.docUrl = newDoc.getUrl();
      r.original = false;
      delete r.parts;
      if (/^Added from Drive/.test(r.notes || '')) r.notes = '';
    } else {
      var doc = DocumentApp.openById(r.docId);
      var imgs = doc.getBody().getImages();
      var picture = imgs.length ? imgs[0].getBlob() : null; // keep whatever picture the Doc already has
      writeDoc_(doc, r, picture);
      doc.setName(r.title);
      doc.saveAndClose();
      if (r.category !== oldCategory) DriveApp.getFileById(r.docId).moveTo(folder);
    }

    sheet.getRange(row, 1, 1, INDEX_HEADERS.length).setValues([rowFor_(r)]);
    return { summary: summarize_(r), recipe: r, oldId: docId };
  } finally { lock.releaseLock(); }
}

/** Moves a recipe to another category folder. */
function changeCategory(docId, category) {
  category = safeName_(category);
  var target = getOrCreateSubfolder_(requireRoot_(), category);
  return updateRow_(docId, function (r) {
    allFileIds_(r).forEach(function (id) { DriveApp.getFileById(id).moveTo(target); });
    r.category = category;
  });
}

/** The recipe's main file plus any extra parts (e.g. photo pt.2). */
function allFileIds_(r) {
  return [r.docId].concat((r.parts || []).map(function (p) { return p.id; }));
}

/** Moves the recipe's file(s) to Drive's trash and removes it from the index. */
function deleteRecipe(docId) {
  var ids = [docId];
  try {
    var rec = getRecipe(docId);
    ids = allFileIds_(rec).concat((rec.originals || []).map(function (o) { return o.id; }));
  } catch (e) { /* not indexed */ }
  ids.forEach(function (id) {
    try { DriveApp.getFileById(id).setTrashed(true); } catch (e) { /* already gone */ }
  });
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = getIndexSheet_();
    var ids = sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues();
    for (var i = ids.length - 1; i >= 1; i--) if (ids[i][0] === docId) sheet.deleteRow(i + 1);
  } finally { lock.releaseLock(); }
  return true;
}

/** Full recipe for the detail view. */
function getRecipe(docId) {
  var sheet = getIndexSheet_();
  var values = sheet.getDataRange().getValues();
  for (var i = 1; i < values.length; i++) {
    if (values[i][0] === docId) return JSON.parse(values[i][12]);
  }
  throw new Error('Recipe not found — it may have been deleted.');
}

/**
 * Finds recipe files (PDFs, photos, Docs…) in your category folders that the app
 * doesn't know about yet and adds them, linked to the original file.
 * "Name pt.1.jpg" / "Name pt.2.jpg" / "Name - alt scan.jpg" become one recipe.
 */
function scanDrive() {
  var root = requireRoot_();
  var sheet = getIndexSheet_();
  var indexId = sheet.getParent().getId();
  var known = {};
  sheet.getDataRange().getValues().slice(1).forEach(function (v) {
    if (!v[0]) return;
    known[v[0]] = true;
    try {
      var rec = JSON.parse(v[12]);
      allFileIds_(rec).concat((rec.originals || []).map(function (o) { return o.id; }))
        .forEach(function (id) { known[id] = true; });
    } catch (e) {}
  });

  var groups = {}, order = [];
  getCategories_(root).forEach(function (cat) {
    var it = getOrCreateSubfolder_(root, cat).getFiles();
    while (it.hasNext()) {
      var f = it.next(), id = f.getId();
      if (known[id] || id === indexId || /script|spreadsheet|folder|shortcut/.test(f.getMimeType())) continue;
      var base = f.getName().replace(/\.[a-z0-9]{2,4}$/i, '')
        .replace(/\s*[-–(]?\s*(pt\.?|part)\s*\d+\)?\s*$/i, '').replace(/\s*-\s*alt(ernate)?\s*scan\s*$/i, '').trim();
      var key = cat + '|' + base.toLowerCase();
      if (!groups[key]) { groups[key] = { cat: cat, base: base, files: [] }; order.push(key); }
      groups[key].files.push(f);
    }
  });

  var rows = order.map(function (key) {
    var g = groups[key];
    g.files.sort(function (a, b) { return a.getName().localeCompare(b.getName()); });
    // Prefer "pt.1" / plain name over "alt scan" as the main file.
    g.files.sort(function (a, b) { return /alt/i.test(a.getName()) - /alt/i.test(b.getName()); });
    var main = g.files[0], dash = g.base.split(/\s+-\s+/);
    var r = {
      title: dash[0], author: dash.slice(1).join(' - '), category: g.cat,
      docId: main.getId(), docUrl: main.getUrl(), image: thumbUrl_(main),
      parts: g.files.slice(1).map(function (f) { return { id: f.getId(), url: f.getUrl() }; }),
      ingredients: [], instructions: [], original: true,
      notes: 'Added from Drive — open the original for the full recipe.',
      added: main.getDateCreated().toISOString()
    };
    return rowFor_(r);
  });
  if (rows.length) {
    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try { sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, INDEX_HEADERS.length).setValues(rows); }
    finally { lock.releaseLock(); }
  }
  return { added: rows.length, state: getAppState() };
}

/**
 * One-time bulk import: takes pasted JSON (an array of index rows) and appends
 * any rows whose file isn't in the index yet. Safe to run twice.
 */
function importRecipeRows(json) {
  var rows;
  try { rows = JSON.parse(json); } catch (e) { throw new Error('That isn’t valid import data — copy the whole file and try again.'); }
  if (!Array.isArray(rows)) throw new Error('Import data should be a list of recipes.');
  var sheet = getIndexSheet_();
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var added = 0, filled = 0;
  try {
    // Map every file already in the index to its row. Rows made by "Find new files
    // in Drive" are empty placeholders (no ingredients/steps): fill those in.
    var byFile = {};
    sheet.getDataRange().getValues().forEach(function (v, i) {
      if (i === 0 || !v[0]) return;
      var rec = {}, placeholder = false;
      try {
        rec = JSON.parse(v[12]);
        placeholder = !!rec.original && !(rec.ingredients || []).length && !(rec.instructions || []).length;
      } catch (e) {}
      allFileIds_(Object.assign({ docId: v[0] }, rec)).forEach(function (id) {
        byFile[id] = { row: i + 1, placeholder: placeholder };
      });
    });

    var fresh = [], overwrite = {}, dropRows = [];
    rows.forEach(function (r) {
      if (!Array.isArray(r) || r.length !== INDEX_HEADERS.length || !r[0]) return;
      var rec;
      try { rec = JSON.parse(r[12]); } catch (e) { return; }
      var hits = allFileIds_(rec).map(function (id) { return byFile[id]; }).filter(Boolean);
      if (!hits.length) { fresh.push(r); return; }
      if (hits.some(function (h) { return !h.placeholder; })) return; // a real recipe is already there
      // Replace the first placeholder; drop any other placeholders for the same files.
      overwrite[hits[0].row] = r;
      hits.slice(1).forEach(function (h) { if (h.row !== hits[0].row && dropRows.indexOf(h.row) < 0) dropRows.push(h.row); });
    });

    Object.keys(overwrite).forEach(function (row) {
      sheet.getRange(+row, 1, 1, INDEX_HEADERS.length).setValues([overwrite[row]]);
      filled++;
    });
    dropRows.sort(function (a, b) { return b - a; }).forEach(function (row) {
      if (!overwrite[row]) sheet.deleteRow(row);
    });
    if (fresh.length) {
      sheet.getRange(sheet.getLastRow() + 1, 1, fresh.length, INDEX_HEADERS.length).setValues(fresh);
      added = fresh.length;
    }
  } finally { lock.releaseLock(); }
  return { added: added + filled, skipped: rows.length - added - filled, state: getAppState() };
}

// ---------------------------------------------------------------- sharing

/**
 * Returns a recipe as a PDF file (base64) so the app can hand it straight to the
 * phone's share sheet. Saved Google Docs are exported directly; anything else
 * (one of Joshua Weissman's, or an old PDF/photo never converted) is written to
 * a temporary Doc that's deleted again right after.
 */
function getSharePdf(recipe) {
  var r = recipe || {};
  var name = pdfName_(r.title);
  if (r.docId && !r.jwSlug) {
    var saved = getRecipe(r.docId);
    name = pdfName_(saved.title);
    if (!saved.original) {
      var pdf = DriveApp.getFileById(saved.docId).getAs('application/pdf');
      return { name: name, base64: Utilities.base64Encode(pdf.getBytes()) };
    }
    r = saved;
  }
  var tempId = makeTempShareDoc_(r);
  try {
    var blob = DriveApp.getFileById(tempId).getAs('application/pdf');
    return { name: name, base64: Utilities.base64Encode(blob.getBytes()) };
  } finally {
    try { DriveApp.getFileById(tempId).setTrashed(true); } catch (e) {}
  }
}

/** A tidy, phone-safe file name like "Pancakes - Waffles Best.pdf". */
function pdfName_(title) {
  var s = (clean(title) || 'Recipe')
    .replace(/["*?<>|:]+/g, '').replace(/\s*[\\\/]+\s*/g, ' - ').replace(/\s+/g, ' ').trim();
  s = (s || 'Recipe').slice(0, 80).replace(/[\s\-—–,.&]+$/, ''); // don't end on a dangling dash
  return (s || 'Recipe') + '.pdf';
}

/** Writes a recipe that isn't a Google Doc yet into a temporary Doc; returns its ID. */
function makeTempShareDoc_(r) {
  var imageBlob = null;
  if (r.original && r.docId) {
    try {
      var orig = DriveApp.getFileById(r.docId);
      if (/^image\/(png|jpe?g|gif)/.test(orig.getMimeType())) imageBlob = orig.getBlob();
    } catch (e) {}
  }
  var copy = Object.assign({}, r);
  delete copy.originals; // links to private Drive files aren't useful to someone else
  copy.category = '';    // your folder names mean nothing to the person you send it to
  if (/^Added from Drive/.test(copy.notes || '')) copy.notes = '';
  var doc = DocumentApp.create(clean(r.title) || 'Recipe');
  writeDoc_(doc, copy, imageBlob);
  doc.saveAndClose();
  return doc.getId();
}

function thumbUrl_(file) {
  return /^image\/|pdf|document/.test(file.getMimeType())
    ? 'https://drive.google.com/thumbnail?sz=w600&id=' + file.getId() : '';
}

/**
 * Turns recipes imported from old PDFs/photos into formatted Google Docs like
 * the ones the app makes, and moves the originals to "_Originals/<category>".
 * Works in batches (Apps Script stops scripts after ~6 minutes); the app calls
 * it again until nothing is left.
 */
function convertOriginals() {
  var started = Date.now();
  var root = requireRoot_();
  var sheet = getIndexSheet_();
  var values = sheet.getDataRange().getValues();
  var converted = 0, failed = [], remaining = 0;

  for (var i = 1; i < values.length; i++) {
    var r;
    try { r = JSON.parse(values[i][12]); } catch (e) { continue; }
    if (!r.original || (!(r.ingredients || []).length && !(r.instructions || []).length)) continue;
    if (Date.now() - started > 4.5 * 60 * 1000) { remaining++; continue; }
    var doc = null, saved = false;
    try {
      var origIds = allFileIds_(r);
      var mainFile = DriveApp.getFileById(origIds[0]);

      // Photo: the website's own photo if we know the site, otherwise the scanned card itself.
      var imageBlob = null, webImage = '';
      if (r.sourceUrl) {
        try {
          var resp = fetchPage_(r.sourceUrl);
          if (resp.getResponseCode() < 400) webImage = parseRecipeHtml(resp.getContentText(), r.sourceUrl).image || '';
        } catch (e) {}
      }
      if (!webImage && /^image\/(png|jpe?g|gif)/.test(mainFile.getMimeType())) imageBlob = mainFile.getBlob();

      doc = DocumentApp.create(r.title);
      var docRec = Object.assign({}, r, { image: webImage });
      docRec.originals = origIds.map(function (id) { return { id: id, url: DriveApp.getFileById(id).getUrl() }; });
      writeDoc_(doc, docRec, imageBlob);
      doc.saveAndClose();
      var docFile = DriveApp.getFileById(doc.getId());
      docFile.moveTo(getOrCreateSubfolder_(root, r.category));

      var archive = getOrCreateSubfolder_(root, ARCHIVE + SEP + r.category);
      origIds.forEach(function (id) { DriveApp.getFileById(id).moveTo(archive); });

      docRec.docId = doc.getId();
      docRec.docUrl = doc.getUrl();
      docRec.image = webImage || r.image || '';
      docRec.original = false;
      delete docRec.parts;
      if (/^Added from Drive/.test(docRec.notes || '')) docRec.notes = '';
      sheet.getRange(i + 1, 1, 1, INDEX_HEADERS.length).setValues([rowFor_(docRec)]);
      saved = true;
      converted++;
    } catch (err) {
      failed.push(r.title + ': ' + err.message);
      // Don't leave a half-made Doc behind; the recipe stays as it was and can be retried.
      if (doc && !saved) { try { DriveApp.getFileById(doc.getId()).setTrashed(true); } catch (e) {} }
    }
  }
  return { converted: converted, remaining: remaining, failed: failed, state: remaining ? null : getAppState() };
}

function writeDoc_(doc, r, imageBlob) {
  var body = doc.getBody();
  body.clear();
  body.setMarginTop(48); body.setMarginBottom(48); body.setMarginLeft(56); body.setMarginRight(56);
  var titlePara = body.getParagraphs()[0];
  titlePara.setText(r.title); // setText returns nothing, so don't chain off it
  titlePara.setHeading(DocumentApp.ParagraphHeading.TITLE);

  if (r.image || imageBlob) {
    try {
      var blob = imageBlob || UrlFetchApp.fetch(r.image, { muteHttpExceptions: true }).getBlob();
      if (/^image\/(png|jpe?g|gif)/.test(blob.getContentType())) {
        var img = body.appendImage(blob);
        var w = img.getWidth(), h = img.getHeight(), max = 460;
        if (w > max) { img.setWidth(max); img.setHeight(Math.round(h * max / w)); }
      }
    } catch (e) { /* image is optional */ }
  }

  var meta = [];
  if (r.servings) meta.push('Serves ' + String(r.servings).replace(/^serves\s*/i, ''));
  if (r.prepTime) meta.push('Prep ' + r.prepTime);
  if (r.cookTime) meta.push('Cook ' + r.cookTime);
  if (r.totalTime) meta.push('Total ' + r.totalTime);
  if (meta.length) body.appendParagraph(meta.join('  ·  ')).setItalic(true);

  var tags = [r.category, r.cuisine].filter(Boolean).join('  ·  ');
  if (tags) body.appendParagraph(tags).setItalic(true);
  if (r.description) body.appendParagraph(r.description).setItalic(false);

  appendList_(body, 'Ingredients', r.ingredients, DocumentApp.GlyphType.BULLET);
  appendList_(body, 'Instructions', r.instructions, DocumentApp.GlyphType.NUMBER);

  if (r.notes) {
    body.appendParagraph('Notes').setHeading(DocumentApp.ParagraphHeading.HEADING2);
    String(r.notes).split(/\n/).forEach(function (line) { body.appendParagraph(line).setItalic(false); });
  }
  if (r.sourceUrl) {
    var p = body.appendParagraph('Source: ').setItalic(false);
    p.appendText(r.sourceUrl).setLinkUrl(r.sourceUrl);
    if (r.author) p.appendText('  (by ' + r.author + ')').setLinkUrl(null);
  } else if (r.author) {
    body.appendParagraph('From ' + r.author).setItalic(false);
  }
  (r.originals || []).forEach(function (o, i) {
    var q = body.appendParagraph('Original file' + (r.originals.length > 1 ? ' (part ' + (i + 1) + ')' : '') + ': ');
    q.setItalic(false);
    q.appendText('open').setLinkUrl(o.url);
  });
}

function appendList_(body, heading, lines, glyph) {
  lines = (lines || []).map(function (l) { return String(l).trim(); }).filter(String);
  if (!lines.length) return;
  body.appendParagraph(heading).setHeading(DocumentApp.ParagraphHeading.HEADING2);
  var first = null;
  lines.forEach(function (line) {
    if (/^#/.test(line)) {
      body.appendParagraph(line.replace(/^#+\s*/, '')).setHeading(DocumentApp.ParagraphHeading.HEADING3);
      first = null; // restart numbering in each section
      return;
    }
    var item = body.appendListItem(line);
    item.setGlyphType(glyph);
    item.setHeading(DocumentApp.ParagraphHeading.NORMAL);
    if (first) item.setListId(first); else first = item;
  });
}

// ---------------------------------------------------------------- Drive helpers

function getRootFolder_() {
  var id = PropertiesService.getScriptProperties().getProperty('FOLDER_ID');
  if (!id) return null;
  try { return DriveApp.getFolderById(id); } catch (e) { return null; }
}

function requireRoot_() {
  var f = getRootFolder_();
  if (!f) throw new Error('Pick your shared recipe folder first (Settings).');
  return f;
}

/**
 * Categories are your folders. A folder that has subfolders contributes
 * "Parent › Child" entries (and itself too if it holds files directly).
 * The starter list is only used when the shared folder has no subfolders yet.
 */
function getCategories_(root) {
  var names = [];
  var it = root.getFolders();
  while (it.hasNext()) {
    var f = it.next(), n = f.getName(), hasSubs = false;
    if (/^_/.test(n)) continue; // "_Originals" and other "_" folders aren't categories
    var subs = f.getFolders();
    while (subs.hasNext()) { names.push(n + SEP + subs.next().getName()); hasSubs = true; }
    if (!hasSubs || f.getFiles().hasNext()) names.push(n);
  }
  if (!names.length) return DEFAULT_CATEGORIES.slice();
  return names.sort(function (a, b) { return a.localeCompare(b); });
}

/** Accepts "Desserts › Cakes" style paths and creates folders as needed. */
function getOrCreateSubfolder_(root, path) {
  var folder = root;
  String(path).split(SEP).map(function (s) { return s.trim(); }).filter(String).forEach(function (name) {
    var it = folder.getFoldersByName(name);
    folder = it.hasNext() ? it.next() : folder.createFolder(name);
  });
  return folder;
}

function safeName_(s) { return String(s).replace(/[\/\\]/g, '-').trim() || 'Other'; }

/** Finds a folder by "Parent › Child" path without creating anything; null if missing. */
function findSubfolder_(root, path) {
  var folder = root, parts = String(path).split(SEP).map(function (s) { return s.trim(); }).filter(String);
  for (var i = 0; i < parts.length; i++) {
    var it = folder.getFoldersByName(parts[i]);
    if (!it.hasNext()) return null;
    folder = it.next();
  }
  return folder;
}

// ---------------------------------------------------------------- categories

/** Your category folders as a tree (folders starting with "_" are internal and left out). */
function getCategoryTree() {
  var root = requireRoot_(), out = [];
  var it = root.getFolders();
  while (it.hasNext()) {
    var f = it.next(), name = f.getName();
    if (/^_/.test(name)) continue;
    var kids = [], sub = f.getFolders();
    while (sub.hasNext()) kids.push(sub.next().getName());
    kids.sort(function (a, b) { return a.localeCompare(b); });
    out.push({ name: name, path: name, children: kids.map(function (k) { return { name: k, path: name + SEP + k }; }) });
  }
  return out.sort(function (a, b) { return a.name.localeCompare(b.name); });
}

/**
 * Renames a category: its Drive folder (and its copy under "_Originals"), plus
 * every recipe filed under it — including recipes in its subfolders when it's a
 * parent like "Desserts".
 */
function renameCategory(path, newName) {
  path = String(path || '').trim();
  newName = safeName_(String(newName || '').replace(/›/g, '-'));
  if (!path) throw new Error('Pick a category to rename.');
  if (/^_/.test(newName)) throw new Error('Category names can’t start with “_” (those folders are hidden).');
  var root = requireRoot_();
  var parts = path.split(SEP).map(function (s) { return s.trim(); });
  var oldName = parts[parts.length - 1];
  if (newName === oldName) return { state: getAppState(), tree: getCategoryTree(), path: path };

  var folder = findSubfolder_(root, path);
  if (!folder) throw new Error('Couldn’t find the “' + path + '” folder in Drive — it may have been renamed or moved already.');
  var parent = parts.length > 1 ? findSubfolder_(root, parts.slice(0, -1).join(SEP)) : root;
  var clash = parent.getFoldersByName(newName);
  while (clash.hasNext()) {
    if (clash.next().getId() !== folder.getId()) throw new Error('There’s already a category called “' + newName + '” there. Pick a different name.');
  }

  var newPath = parts.slice(0, -1).concat([newName]).join(SEP);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    folder.setName(newName);
    var archived = findSubfolder_(root, ARCHIVE + SEP + path);
    if (archived) { try { archived.setName(newName); } catch (e) {} }

    // Re-file every recipe in this category (and in its subcategories).
    var sheet = getIndexSheet_();
    var values = sheet.getDataRange().getValues();
    for (var i = 1; i < values.length; i++) {
      var cat = String(values[i][2] || '');
      if (cat !== path && cat.indexOf(path + SEP) !== 0) continue;
      var updated = newPath + cat.slice(path.length);
      values[i][2] = updated;
      try {
        var rec = JSON.parse(values[i][12]);
        rec.category = updated;
        values[i][12] = JSON.stringify(rec);
      } catch (e) {}
      sheet.getRange(i + 1, 1, 1, INDEX_HEADERS.length).setValues([values[i]]);
    }
  } finally { lock.releaseLock(); }
  return { state: getAppState(), tree: getCategoryTree(), path: newPath };
}

// ---------------------------------------------------------------- index sheet

function getIndexSheet_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('INDEX_ID');
  var ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) {
    var root = requireRoot_();
    var it = root.getFilesByName(INDEX_NAME);
    if (it.hasNext()) {
      ss = SpreadsheetApp.open(it.next());
    } else {
      ss = SpreadsheetApp.create(INDEX_NAME);
      DriveApp.getFileById(ss.getId()).moveTo(root);
      var sh = ss.getSheets()[0];
      sh.setName('Recipes');
      sh.appendRow(INDEX_HEADERS);
      sh.setFrozenRows(1);
      sh.getRange(1, 1, 1, INDEX_HEADERS.length).setFontWeight('bold');
      sh.hideColumns(13); // raw JSON
    }
    props.setProperty('INDEX_ID', ss.getId());
  }
  return ss.getSheets()[0];
}

function rowFor_(r) {
  return [r.docId, r.title, r.category, r.cuisine || '', r.totalTime || '', r.servings || '',
    r.image || '', r.sourceUrl || '', r.docUrl, r.added, r.keywords || '',
    (r.ingredients || []).join('\n'), JSON.stringify(r)];
}

function summarize_(r) {
  return {
    id: r.docId, title: r.title, category: r.category, cuisine: r.cuisine || '',
    totalTime: r.totalTime || '', image: r.image || '', docUrl: r.docUrl, added: r.added,
    favorite: !!r.favorite, tried: !!r.tried, source: r.sourceUrl || '',
    search: [r.title, r.category, r.cuisine, r.keywords, (r.ingredients || []).join(' ')].join(' ').toLowerCase()
  };
}

// ---------------------------------------------------------------- Joshua Weissman

var JW_BASE = 'https://www.joshuaweissman.com';
var JW_SHEET = 'Joshua Weissman';
var JW_HEADERS = ['Slug', 'Title', 'Image', 'Category', 'Time', 'Position', 'Favorite', 'Tried'];
var JW_MARK_COL = { favorite: 7, tried: 8 }; // sheet columns for each kind of mark

/**
 * His recipe catalog, kept in a "Joshua Weissman" tab of the Recipe Index.
 * Every call checks his newest list pages for new recipes; once a week (or on
 * request) it re-reads the whole list so nothing added further down is missed.
 */
function getWeissman(forceFull) {
  var sheet = getJwSheet_();
  var props = PropertiesService.getScriptProperties();
  var lastFull = +props.getProperty('JW_FULL_AT') || 0;
  var rows = sheet.getLastRow() > 1 ? sheet.getRange(2, 1, sheet.getLastRow() - 1, JW_HEADERS.length).getValues() : [];
  var added = 0;

  if (forceFull || !rows.length || Date.now() - lastFull > 7 * 864e5) {
    var all = jwScanAll_();
    if (all.length) {
      var prev = {}, onSite = {};
      rows.forEach(function (r) { prev[r[0]] = r; });
      added = rows.length ? all.filter(function (c) { return !prev[c.slug]; }).length : 0;
      var keep = function (slug, col) { return prev[slug] && prev[slug][col] ? 'yes' : ''; };
      var oldRows = rows;
      rows = all.map(function (c, i) {
        onSite[c.slug] = true;
        return [c.slug, c.title, c.image, c.category, c.time, i, keep(c.slug, 6), keep(c.slug, 7)];
      });
      // Keep favorited/tried ones even if he takes a recipe down, so they don't silently vanish.
      oldRows.forEach(function (r) {
        if ((r[6] || r[7]) && !onSite[r[0]]) rows.push(r.slice(0, 5).concat([rows.length, r[6], r[7]]));
      });
      sheet.getRange(2, 1, Math.max(sheet.getLastRow() - 1, 1), JW_HEADERS.length).clearContent();
      sheet.getRange(2, 1, rows.length, JW_HEADERS.length).setValues(rows);
      props.setProperty('JW_FULL_AT', String(Date.now()));
    }
  } else {
    // Quick check: newest pages first, stop at the first page with nothing new.
    var known = {};
    rows.forEach(function (r) { known[r[0]] = true; });
    var key = null, fresh = [];
    for (var p = 1; p <= 3; p++) {
      var html = jwFetch_(jwPageUrl_(key, p));
      if (p === 1) key = jwPageKey_(html);
      var news = jwParseCards_(html).filter(function (c) { return !known[c.slug]; });
      fresh = fresh.concat(news);
      if (!news.length || !key) break;
    }
    if (fresh.length) {
      var base = -Date.now();
      var newRows = fresh.map(function (c, i) { return [c.slug, c.title, c.image, c.category, c.time, base + i, '', '']; });
      sheet.getRange(sheet.getLastRow() + 1, 1, newRows.length, JW_HEADERS.length).setValues(newRows);
      rows = rows.concat(newRows);
      added = newRows.length;
    }
  }

  rows.sort(function (a, b) { return a[5] - b[5]; });
  return {
    added: added,
    checkedAt: new Date().toISOString(),
    recipes: rows.map(jwRowToRecipe_)
  };
}

function jwRowToRecipe_(r) {
  return { slug: r[0], title: r[1], image: r[2], category: r[3], time: r[4], favorite: !!r[6], tried: !!r[7],
    url: JW_BASE + '/recipes/' + r[0] };
}

/** Marks one of his recipes as a favorite or as tried (shared with everyone using the app). */
function setWeissmanMark(slug, kind, on) {
  var col = JW_MARK_COL[kind];
  if (!col) throw new Error('Unknown mark: ' + kind);
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = getJwSheet_();
    if (sheet.getLastRow() < 2) throw new Error('Open the Weissman tab first so his recipe list loads.');
    var slugs = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
    for (var i = 0; i < slugs.length; i++) {
      if (slugs[i][0] === slug) { sheet.getRange(i + 2, col).setValue(on ? 'yes' : ''); return true; }
    }
  } finally { lock.releaseLock(); }
  throw new Error('That recipe isn’t in his list anymore.');
}

function setWeissmanFavorite(slug, on) { return setWeissmanMark(slug, 'favorite', on); }

/** His favorited or tried recipes, for the main tab's filters (no website check needed). */
function jwFavorites_() {
  var ss = getIndexSheet_().getParent();
  var sheet = ss.getSheetByName(JW_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, JW_HEADERS.length).getValues()
    .filter(function (r) { return r[0] && (r[6] || r[7]); }).map(jwRowToRecipe_);
}

function getJwSheet_() {
  var ss = getIndexSheet_().getParent();
  var sh = ss.getSheetByName(JW_SHEET);
  if (!sh) {
    sh = ss.insertSheet(JW_SHEET, ss.getSheets().length);
    sh.appendRow(JW_HEADERS);
    sh.setFrozenRows(1);
  }
  // Tabs made by older versions have fewer header columns.
  if (sh.getRange(1, JW_HEADERS.length).getValue() !== JW_HEADERS[JW_HEADERS.length - 1]) {
    sh.getRange(1, 1, 1, JW_HEADERS.length).setValues([JW_HEADERS]).setFontWeight('bold');
  }
  return sh;
}

function jwPageUrl_(key, page) {
  return JW_BASE + '/recipes' + (page > 1 && key ? '?' + key + '_page=' + page : '');
}

function jwPageKey_(html) {
  var m = String(html).match(/\?([a-z0-9]+)_page=\d+/i);
  return m ? m[1] : null;
}

function jwFetch_(url) {
  var resp = fetchPage_(url);
  if (resp.getResponseCode() >= 400) throw new Error('joshuaweissman.com didn’t respond (error ' + resp.getResponseCode() + '). Try again later.');
  return resp.getContentText();
}

/** Reads every list page, a batch at a time, until a page has no recipes. */
function jwScanAll_() {
  var first = jwFetch_(jwPageUrl_(null, 1));
  var key = jwPageKey_(first);
  var seen = {}, all = [];
  function take(cards) {
    var n = 0;
    cards.forEach(function (c) { if (!seen[c.slug]) { seen[c.slug] = true; all.push(c); n++; } });
    return n;
  }
  take(jwParseCards_(first));
  if (!key) return all;
  for (var p = 2; p < 300; p += 15) {
    var reqs = [];
    for (var q = p; q < p + 15; q++) {
      reqs.push({ url: jwPageUrl_(key, q), muteHttpExceptions: true, followRedirects: true,
        headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' } });
    }
    var done = false;
    UrlFetchApp.fetchAll(reqs).forEach(function (resp) {
      if (done) return;
      if (resp.getResponseCode() >= 400 || !take(jwParseCards_(resp.getContentText()))) done = true;
    });
    if (done) break;
  }
  return all;
}

/** Pulls slug, title, photo, category and time out of each recipe card. */
function jwParseCards_(html) {
  var out = [];
  String(html).split('recipe-card-wrapper').slice(1).forEach(function (chunk) {
    var slug = (chunk.match(/href="\/recipes\/([^"#?\/]+)"/) || [])[1];
    if (!slug) return;
    var title = clean((chunk.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/) || [])[1]);
    var srcset = (chunk.match(/srcset="([^"]+)"/) || [])[1] || '';
    var image = (srcset.split(',')[0] || '').trim().split(/\s+/)[0] || (chunk.match(/<img[^>]+src="([^"]+)"/) || [])[1] || '';
    var category = clean((chunk.match(/class="category-tag"[^>]*>([\s\S]*?)<\/div>/) || [])[1]);
    var time = clean((chunk.match(/class="recipe-time[^"]*"[^>]*>([\s\S]*?)<\/div>/) || [])[1]);
    out.push({ slug: slug, title: title || slug.replace(/-/g, ' '), image: image, category: category, time: time });
  });
  return out;
}

/**
 * Marks a recipe as a favorite or as tried. Marks live in the shared index,
 * so everyone using the app sees them.
 */
function setMark(docId, kind, on) {
  if (kind !== 'favorite' && kind !== 'tried') throw new Error('Unknown mark: ' + kind);
  return updateRow_(docId, function (r) { r[kind] = !!on; });
}

function setFavorite(docId, on) { return setMark(docId, 'favorite', on); }

function listRecipes_() {
  var sheet = getIndexSheet_();
  var values = sheet.getDataRange().getValues();
  var out = [];
  for (var i = 1; i < values.length; i++) {
    var v = values[i];
    if (!v[0]) continue;
    var rec = {};
    try { rec = JSON.parse(v[12]) || {}; } catch (e) {}
    if (!v[11]) v[11] = (rec.ingredients || []).join(' '); // rows added outside the app
    out.push({
      id: v[0], title: v[1], category: v[2], cuisine: v[3], totalTime: v[4], image: v[6],
      docUrl: v[8], added: v[9] instanceof Date ? v[9].toISOString() : String(v[9]),
      favorite: !!rec.favorite, tried: !!rec.tried, source: v[7] || '',
      search: [v[1], v[2], v[3], v[10], v[11]].join(' ').toLowerCase()
    });
  }
  out.sort(function (a, b) { return a.added < b.added ? 1 : -1; });
  return out;
}

function findRowBySource_(url) {
  if (!getRootFolder_()) return null;
  var norm = function (u) { return String(u).replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase(); };
  var values = getIndexSheet_().getDataRange().getValues();
  for (var i = 1; i < values.length; i++) {
    if (values[i][7] && norm(values[i][7]) === norm(url)) return { title: values[i][1] };
  }
  return null;
}

function updateRow_(docId, mutate) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = getIndexSheet_();
    var values = sheet.getDataRange().getValues();
    for (var i = 1; i < values.length; i++) {
      if (values[i][0] !== docId) continue;
      var r = JSON.parse(values[i][12]);
      mutate(r);
      sheet.getRange(i + 1, 1, 1, INDEX_HEADERS.length).setValues([rowFor_(r)]);
      return summarize_(r);
    }
  } finally { lock.releaseLock(); }
  throw new Error('Recipe not found in the index.');
}
