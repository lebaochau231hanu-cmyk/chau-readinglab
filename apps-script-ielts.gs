/**
 * Chau's Reading LAB – Reading for IELTS backend (Google Apps Script)
 * ------------------------------------------------------------------
 * What it does
 *   - Saves every article/test in the Google Sheet (tab "Tests") so a student link shows the same test.
 *   - Fetches article pages server-side (no CORS problems), with an Internet Archive fallback.
 *   - Writes IELTS questions + an English summary with AI (Claude or Gemini).
 *   - Looks up words in the Oxford Learner's Dictionaries and explains collocations/phrases with AI.
 *
 * Setup (once)
 *   1. Create a Google Sheet → Extensions → Apps Script → paste this whole file → Save.
 *   2. Project Settings (gear) → Script Properties → add:
 *        TEACHER_PIN        a PIN only you know (needed to add / delete / regenerate tests)
 *        ANTHROPIC_API_KEY  your Claude API key   (console.anthropic.com)   – or –
 *        GEMINI_API_KEY     your Gemini API key   (aistudio.google.com)
 *      Optional: AI_MODEL (default claude-opus-5-5 / gemini-flash-latest), AI_EFFORT (low|medium|high, Claude only, default low)
 *   3. Deploy → New deployment → Web app → Execute as: Me, Who has access: Anyone → Deploy → copy the /exec URL.
 *   4. Paste that URL into ielts.html (const API_URL = "...").
 *   After editing this script: Deploy → Manage deployments → Edit → Version: New version (the URL stays the same).
 */

const TAB = 'Tests', LOOKUP_TAB = 'Lookups', CHUNK = 45000, MAX_CHUNKS = 12;
const HEAD = ['ID', 'Created', 'Updated', 'Title', 'Source', 'URL', 'Words', 'Status'];
const PROPS = PropertiesService.getScriptProperties();

function doGet(e) { return out(handle(e.parameter || {})); }
function doPost(e) {
  let b = {};
  try { b = JSON.parse(e.postData.contents); } catch (_) {}
  return out(handle(b));
}
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function handle(b) {
  try {
    const op = b.op || 'ping';
    if (op === 'ping') return { ok: true, ai: provider() ? provider().name : '', pin: !!PROPS.getProperty('TEACHER_PIN') };
    if (op === 'list') return { ok: true, items: listTests() };
    if (op === 'get') { const d = readTest(b.id); return d ? { ok: true, test: d } : { ok: false, error: 'Test not found.' }; }
    if (op === 'oxford') return { ok: true, entry: oxford(String(b.q || '')) };
    if (op === 'phrase') return { ok: true, entry: phrase(String(b.q || ''), String(b.context || '')) };
    // Anyone (also students) may ask for questions for an article that has none or too few yet
    if (op === 'autogen') return autogen(String(b.id || ''));
    // Teacher-only actions
    const pin = PROPS.getProperty('TEACHER_PIN');
    if (pin && String(b.pin || '') !== pin) return { ok: false, error: 'PIN', message: 'Wrong or missing teacher PIN.' };
    if (op === 'checkpin') return { ok: true };
    if (op === 'fetch') return fetchPage(String(b.url || ''), !!b.archive);
    if (op === 'save') return { ok: true, id: saveTest(b.data) };
    if (op === 'delete') { deleteTest(b.id); return { ok: true }; }
    if (op === 'generate') return withGenLock(String(b.id || ''), () => generate(b.id, b.plan || []));
    return { ok: false, error: 'Unknown op' };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
}

/* ---------------- Sheet storage ---------------- */
function sheet(name, head) {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); sh.appendRow(head); sh.setFrozenRows(1); sh.getRange(1, 1, 1, head.length).setFontWeight('bold'); }
  return sh;
}
function testsSheet() {
  const head = HEAD.concat(Array.from({ length: MAX_CHUNKS }, (_, i) => 'Data' + (i + 1)));
  return sheet(TAB, head);
}
function findRow(sh, id) {
  const last = sh.getLastRow();
  if (last < 2) return -1;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) return i + 2;
  return -1;
}
function listTests() {
  const sh = testsSheet(), last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, HEAD.length).getValues()
    .filter(r => r[0])
    .map(r => ({ id: String(r[0]), created: r[1] instanceof Date ? r[1].toISOString() : String(r[1]), title: r[3], source: r[4], url: r[5], words: r[6], status: r[7] }))
    .reverse();
}
function readTest(id) {
  const sh = testsSheet(), row = findRow(sh, id);
  if (row < 0) return null;
  const vals = sh.getRange(row, HEAD.length + 1, 1, MAX_CHUNKS).getValues()[0];
  return JSON.parse(vals.join(''));
}
function saveTest(d) {
  if (!d || !Array.isArray(d.paras) || !d.paras.length) throw new Error('Nothing to save.');
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = testsSheet();
    if (!d.id) d.id = newId();
    const now = new Date();
    d.updated = now.toISOString();
    if (!d.created) d.created = d.updated;
    const json = JSON.stringify(d);
    const parts = [];
    for (let i = 0; i < json.length; i += CHUNK) parts.push(json.slice(i, i + CHUNK));
    if (parts.length > MAX_CHUNKS) throw new Error('This article is too long to save. Try trimming it.');
    while (parts.length < MAX_CHUNKS) parts.push('');
    const status = d.test && d.test.sections && d.test.sections.length ? 'Ready' : (d.genError ? 'AI error' : 'Article only');
    const row = [d.id, new Date(d.created), now, d.title || '', d.source || '', d.url || '', d.words || '', status].concat(parts);
    let r = findRow(sh, d.id);
    if (r < 0) { r = sh.getLastRow() + 1; }
    // Text format stops Sheets from turning a data chunk into a number or formula
    sh.getRange(r, 1, 1, 1).setNumberFormat('@');
    sh.getRange(r, 4, 1, row.length - 3).setNumberFormat('@');
    sh.getRange(r, 2, 1, 2).setNumberFormat('yyyy-mm-dd hh:mm');
    row[6] = String(row[6]);
    sh.getRange(r, 1, 1, row.length).setValues([row]);
    return d.id;
  } finally { lock.releaseLock(); }
}
function deleteTest(id) {
  const sh = testsSheet(), r = findRow(sh, id);
  if (r > 0) sh.deleteRow(r);
}
function newId() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 7; i++) s += abc[Math.floor(Math.random() * abc.length)];
  return s;
}

/* ---------------- Fetch article pages ---------------- */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
function getHtml(url) {
  const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': UA, 'Accept-Language': 'en-GB,en;q=0.9', 'Accept': 'text/html,application/xhtml+xml' } });
  return { code: r.getResponseCode(), html: r.getContentText() };
}
function fetchPage(url, archive) {
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'Please enter a full link starting with http:// or https://' };
  if (!archive) {
    const r = getHtml(url);
    if (r.code < 400 && r.html.length > 500) return { ok: true, html: r.html.slice(0, 3000000), from: 'site' };
    return { ok: false, error: 'The site answered with code ' + r.code + '.' };
  }
  const a = JSON.parse(UrlFetchApp.fetch('https://archive.org/wayback/available?url=' + encodeURIComponent(url), { muteHttpExceptions: true }).getContentText() || '{}');
  const snap = a && a.archived_snapshots && a.archived_snapshots.closest;
  if (!snap || !snap.url) return { ok: false, error: 'No archived copy found.' };
  const raw = snap.url.replace(/\/web\/(\d+)\//, '/web/$1id_/');
  const r = getHtml(raw);
  if (r.code < 400) return { ok: true, html: r.html.slice(0, 3000000), from: 'archive', archiveUrl: snap.url };
  return { ok: false, error: 'Archive answered with code ' + r.code + '.' };
}

/* ---------------- AI ---------------- */
function provider() {
  const ak = PROPS.getProperty('ANTHROPIC_API_KEY'), gk = PROPS.getProperty('GEMINI_API_KEY');
  if (ak) return { name: 'claude', key: ak, model: PROPS.getProperty('AI_MODEL') || 'claude-opus-5-5' };
  if (gk) return { name: 'gemini', key: gk, model: PROPS.getProperty('AI_MODEL') || 'gemini-flash-latest' };
  return null;
}
function aiRequest(p, system, prompt, maxTokens) {
  if (p.name === 'claude') {
    return {
      url: 'https://api.anthropic.com/v1/messages', method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { 'x-api-key': p.key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
      payload: JSON.stringify({
        model: p.model, max_tokens: maxTokens || 8000, fallbacks: 'default',
        output_config: { effort: PROPS.getProperty('AI_EFFORT') || 'low' },
        system: system, messages: [{ role: 'user', content: prompt }]
      })
    };
  }
  return {
    url: 'https://generativelanguage.googleapis.com/v1beta/models/' + p.model + ':generateContent', method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-goog-api-key': p.key },
    payload: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', maxOutputTokens: Math.max(24000, maxTokens || 0) } // room for Gemini's thinking tokens
    })
  };
}
function aiText(p, resp) {
  const code = resp.getResponseCode();
  let body = {};
  try { body = JSON.parse(resp.getContentText() || '{}'); } catch (e) { throw new Error('AI error ' + code + ': unreadable reply'); }
  if (code >= 400) throw new Error('AI error ' + code + ': ' + ((body.error && (body.error.message || body.error.type)) || 'unknown'));
  if (p.name === 'claude') {
    if (body.stop_reason === 'refusal') throw new Error('The AI declined this article.');
    return (body.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  }
  const c = body.candidates && body.candidates[0];
  if (c && c.finishReason === 'MAX_TOKENS') throw new Error('The AI reply was cut off (too long).');
  return ((c && c.content && c.content.parts) || []).map(x => x.text || '').join('');
}
function parseJson(t) {
  t = String(t || '').replace(/^```(?:json)?/m, '').replace(/```\s*$/m, '');
  const a = t.indexOf('{'), z = t.lastIndexOf('}');
  if (a < 0 || z < a) throw new Error('The AI reply was not JSON.');
  return JSON.parse(t.slice(a, z + 1));
}
// Runs all jobs in parallel; jobs that fail (busy server, rate limit, broken JSON) are tried again, up to 3 rounds.
function aiAll(jobs, check) {
  const p = provider();
  if (!p) throw new Error('No AI key yet. Add ANTHROPIC_API_KEY or GEMINI_API_KEY in Script Properties.');
  const out = jobs.map(() => ({ _error: 'not run' }));
  let todo = jobs.map((j, i) => i);
  for (let round = 0; round < 3 && todo.length; round++) {
    if (round) Utilities.sleep(4000 * round);
    const resps = UrlFetchApp.fetchAll(todo.map(i => aiRequest(p, jobs[i].system, jobs[i].prompt, jobs[i].max)));
    resps.forEach((r, k) => {
      const i = todo[k];
      try {
        const j = parseJson(aiText(p, r));
        if (check && !check(j, i)) throw new Error('The AI reply had no usable questions.');
        out[i] = j;
      } catch (e) { out[i] = { _error: String(e.message || e) }; }
    });
    todo = todo.filter(i => out[i]._error);
  }
  return out;
}

const SYSTEM_ITEM_WRITER = [
  'You are a senior IELTS Academic Reading item writer and examiner with 20 years of experience writing Cambridge IELTS-style tests.',
  'You write questions that follow official IELTS conventions exactly: official rubric wording, paraphrase rather than copying the text, plausible distractors, one defensible answer per question, and answers that can be located in the passage.',
  'Rules you always follow:',
  '- TRUE/FALSE/NOT GIVEN (facts) and YES/NO/NOT GIVEN (the writer\'s views/claims) statements follow the order of the passage. Use roughly a balanced mix of the three answers, always with at least one NOT GIVEN. FALSE = the passage directly contradicts it; NOT GIVEN = the passage does not say (even if it is plausible). Avoid absolute trick words used carelessly.',
  '- Completion tasks (summary, notes, sentence, short answer) use words copied exactly from the passage, respect the word limit, follow passage order within the section, and the gap must be grammatically correct. Give acceptable variants in "alt" (e.g. singular/plural, with/without article if both fit).',
  '- Matching headings: headings summarise the MAIN idea of a whole paragraph, not a detail; give 2-3 more headings than paragraphs as distractors; headings must not reuse the key words of the paragraph.',
  '- Matching information: statements describe a specific piece of information (an example, a reason, a comparison, a description...) found in one paragraph; start each statement with a noun phrase such as "a reference to...", "an example of...", "a description of...". A letter may be used more than once.',
  '- Matching features: people/organisations/places named in the passage, listed as options A, B, C...; statements paraphrase what they said or did.',
  '- Sentence endings: more endings than beginnings; every ending must be grammatically possible with every beginning.',
  '- Multiple choice: 4 options A-D, one correct, distractors use words from the passage but are wrong.',
  '- Evidence: every item lists the sentence id(s) (like "C3") that contain the answer. For NOT GIVEN give the sentence(s) where the topic is discussed.',
  '- "explain" is one or two short sentences in simple English showing the paraphrase (e.g. "\'rose sharply\' in the passage = \'increased significantly\'"). For NOT GIVEN explain what the passage does not say.',
  'Reply with ONE JSON object only, no markdown fences, no comments.'
].join('\n');

const TYPE_GUIDE = {
  tfng: 'TRUE / FALSE / NOT GIVEN (or YES / NO / NOT GIVEN if the passage is mainly the writer\'s opinions – then set type "ynng"). Instructions example: "Do the following statements agree with the information given in the reading passage? Write TRUE if the statement agrees with the information, FALSE if the statement contradicts the information, NOT GIVEN if there is no information on this." Each item: q = statement, answer = TRUE|FALSE|NOT GIVEN (or YES|NO|NOT GIVEN).',
  headings: 'Matching headings. "options" = list of headings with keys i, ii, iii, iv... (2-3 more than the number of items). Each item: q = "Paragraph B" etc., answer = roman key. Instructions: "The reading passage has N paragraphs, A-X. Choose the correct heading for each paragraph from the list of headings below. Write the correct number, i-x."',
  match_info: 'Matching information. Each item: q = statement ("a reference to ..."), answer = paragraph letter. Instructions: "The reading passage has N paragraphs, A-X. Which paragraph contains the following information? Write the correct letter, A-X. NB You may use any letter more than once." Do not give options (the paragraph letters are the options).',
  match_features: 'Matching features. "options" = people/organisations/places (keys A, B, C...) named in the passage. Each item: q = statement, answer = option key. Instructions: "Look at the following statements and the list of people below. Match each statement with the correct person, A-X. NB You may use any letter more than once." (adapt "people" to what the options are)',
  endings: 'Matching sentence endings. Each item: q = sentence beginning, answer = key of the correct ending. "options" = endings A, B, C... (2-3 more than items). Instructions: "Complete each sentence with the correct ending, A-X, below."',
  mcq: 'Multiple choice. Each item: q = question stem, "choices" = [{key:"A",text},{key:"B"...},{key:"C"...},{key:"D"...}], answer = correct key. Instructions: "Choose the correct letter, A, B, C or D."',
  summary: 'Summary completion using words from the passage. Give a "title" for the summary and "text" = a coherent summary paragraph of one part of the passage containing gaps written as [[n]] where n is the question number. Items: q = "" (empty), answer = exact word(s) from the passage. Set "limit" e.g. "NO MORE THAN TWO WORDS" and "maxWords" 2. Instructions: "Complete the summary below. Choose NO MORE THAN TWO WORDS from the passage for each answer."',
  summary_bank: 'Summary completion with a box of words. "title", "text" with gaps [[n]], "options" = word/phrase box with keys A, B, C... (about twice as many options as gaps, same word class distractors, options are paraphrases rather than copied words). Items: q = "", answer = option key. Instructions: "Complete the summary using the list of words, A-X, below."',
  notes: 'Note completion. "title" = notes heading; "text" = notes as several short lines (use \\n between lines, sub-points start with "• ") containing gaps [[n]]. Items: q = "", answer = exact word(s) from the passage. Set "limit" and "maxWords" (usually ONE WORD ONLY / 1). Instructions: "Complete the notes below. Choose ONE WORD ONLY from the passage for each answer."',
  sentence: 'Sentence completion. Each item: q = a sentence paraphrasing the passage with one gap written as [[n]]; answer = exact word(s) from the passage. Set "limit" and "maxWords" (e.g. "NO MORE THAN TWO WORDS", 2). Instructions: "Complete the sentences below. Choose NO MORE THAN TWO WORDS from the passage for each answer."',
  short: 'Short-answer questions. Each item: q = a wh- question; answer = exact word(s) from the passage. Set "limit" and "maxWords" (e.g. "NO MORE THAN THREE WORDS", 3). Instructions: "Answer the questions below. Choose NO MORE THAN THREE WORDS from the passage for each answer."'
};

function passageText(d) {
  return d.paras.map(p => 'Paragraph ' + p.label + ':\n' + p.sents.map((s, i) => '[' + p.label + (i + 1) + '] ' + s).join(' ')).join('\n\n');
}

function sectionJob(d, sec, start) {
  const end = start + sec.count - 1;
  const letters = d.paras.map(p => p.label);
  const prompt = [
    'PASSAGE (title: "' + (d.title || '') + '"). Paragraphs are labelled ' + letters[0] + '-' + letters[letters.length - 1] + '; every sentence has an id in square brackets.',
    '',
    passageText(d),
    '',
    'TASK: Write ONE IELTS question section of this type:',
    TYPE_GUIDE[sec.type] || TYPE_GUIDE.tfng,
    'Number of questions: exactly ' + sec.count + ', numbered ' + start + ' to ' + end + '.',
    sec.focus ? 'Focus: ' + sec.focus : '',
    'The other sections of this test are: ' + (sec.others || 'none') + '. Do not test the same piece of information twice.',
    '',
    'Return JSON: {"type":"' + sec.type + '","instructions":"...","title":"","limit":"","maxWords":0,"options":[{"key":"","text":""}],"text":"","items":[{"n":' + start + ',"q":"...","choices":[],"answer":"...","alt":[],"evidence":["B2"],"explain":"..."}]}',
    'Leave unused fields empty. Paragraph letters in instructions must be ' + letters[0] + '-' + letters[letters.length - 1] + '.'
  ].join('\n');
  return { system: SYSTEM_ITEM_WRITER, prompt: prompt, max: 8000 };
}

function summaryJob(d) {
  const prompt = [
    'ARTICLE (title: "' + (d.title || '') + '"):', '', passageText(d), '',
    'Write study notes for IELTS students (B1-C1). Return JSON:',
    '{"gist":"one sentence giving the main idea","summary":"an English summary of 120-170 words in your own words, neutral academic tone, in 1-2 paragraphs","points":["4-6 key points, each one short sentence"],',
    '"vocab":[{"word":"useful word or collocation exactly as it appears in the article","pos":"n/v/adj/adv/phrase","meaning":"simple English definition","example":"the sentence id where it appears, e.g. B2"}]}',
    'Choose 8-10 vocab items that are useful for IELTS (topic vocabulary and collocations), not names.'
  ].join('\n');
  return { system: 'You are an expert IELTS teacher. Reply with ONE JSON object only.', prompt: prompt, max: 4000 };
}

function cleanSection(s, start, letters) {
  const items = (s.items || []).filter(it => it && String(it.answer || '').trim());
  const map = {};
  items.forEach((it, i) => { map[it.n] = start + i; it.n = start + i; });
  const fix = t => String(t || '').replace(/\[\[(\d+)\]\]/g, (m, n) => '[[' + (map[n] || n) + ']]');
  items.forEach(it => {
    it.q = fix(it.q);
    it.answer = String(it.answer).trim();
    it.alt = (it.alt || []).map(String);
    it.evidence = (it.evidence || []).map(e => String(e).toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(e => letters.indexOf(e.charAt(0)) > -1);
    it.choices = it.choices || [];
  });
  s.text = fix(s.text);
  s.items = items;
  s.options = (s.options || []).filter(o => o && o.key);
  return s;
}

function planFor(d, plan) {
  const n = d.paras.length;
  if (plan && plan.length) return plan;
  const pick = a => a[Math.floor(Math.random() * a.length)];
  const first = n >= 4 && n <= 9 ? { type: 'headings', count: Math.min(n, 7) } : { type: pick(['match_info', 'match_features', 'match_info']), count: 5 };
  const second = { type: 'tfng', count: 5 };
  const third = { type: pick(['summary', 'summary_bank', 'sentence', 'mcq', 'notes', 'endings', 'short']), count: 13 - first.count - second.count };
  if (third.type === 'mcq') third.count = Math.min(third.count, 4);
  return [first, second, third];
}

function generate(id, plan) {
  const d = readTest(id);
  if (!d) return { ok: false, error: 'Test not found.' };
  const secs = planFor(d, plan).filter(s => TYPE_GUIDE[s.type] && s.count > 0);
  const names = secs.map(s => s.type).join(', ');
  let start = 1;
  const starts = secs.map(s => { const st = start; start += s.count; return st; });
  secs.forEach((s, i) => {
    s.others = names;
    if (/summary|notes|sentence|short/.test(s.type) && !s.focus) s.focus = 'one connected part of the passage (about two or three paragraphs), questions in passage order.';
  });
  const jobs = secs.map((s, i) => sectionJob(d, s, starts[i])).concat([summaryJob(d)]);
  const letters = d.paras.map(p => p.label);
  const res = aiAll(jobs, (j, i) => i >= secs.length || (j.items || []).filter(it => it && String(it.answer || '').trim()).length >= Math.min(3, secs[i].count));
  const errors = [];
  const sections = [];
  let n = 1;
  res.slice(0, secs.length).forEach((r, i) => {
    if (r._error) { errors.push(r._error); return; }
    r.type = r.type || secs[i].type;
    const s = cleanSection(r, n, letters);
    if (s.items.length) { sections.push(s); n += s.items.length; }
  });
  const sum = res[res.length - 1];
  if (!sum._error) d.summary = sum; else errors.push(sum._error);
  if (sections.length) { d.test = { sections: sections, total: n - 1, made: new Date().toISOString(), ai: provider().name }; if (errors.length) d.test.warnings = errors; delete d.genError; }
  else d.genError = errors[0] || 'No questions were produced.';
  saveTest(d);
  return { ok: !!sections.length, test: d, error: d.genError || '', warnings: errors };
}

// Questions for an article with none (or too few): used automatically when anyone opens the article.
function autogen(id) {
  const d = readTest(id);
  if (!d) return { ok: false, error: 'Test not found.' };
  if (d.test && d.test.total >= 10) return { ok: true, test: d };
  // a short set made in the last 10 minutes: do not try again on every page open
  if (d.test && d.test.made && Date.now() - new Date(d.test.made).getTime() < 600000) return { ok: true, test: d };
  if (!provider()) return { ok: false, error: 'No AI key yet.' };
  return withGenLock(id, () => generate(id, []));
}
// Stops two people (e.g. teacher and a student) writing questions for the same article at the same time
function withGenLock(id, fn) {
  const cache = CacheService.getScriptCache(), key = 'gen-' + id;
  if (cache.get(key)) return { ok: false, busy: true, error: 'Questions for this article are being written right now. Please wait a minute.' };
  cache.put(key, '1', 330);
  try { return fn(); } finally { cache.remove(key); }
}

/* ---------------- Dictionary ---------------- */
function lookupSheetGet(key) {
  const c = CacheService.getScriptCache().get(key);
  if (c) return JSON.parse(c);
  const sh = sheet(LOOKUP_TAB, ['Key', 'Data', 'Saved']), last = sh.getLastRow();
  if (last < 2) return null;
  const f = sh.getRange(2, 1, last - 1, 1).createTextFinder(key).matchEntireCell(true).findNext();
  return f ? JSON.parse(sh.getRange(f.getRow(), 2).getValue()) : null;
}
function lookupSheetPut(key, obj) {
  const s = JSON.stringify(obj);
  try { CacheService.getScriptCache().put(key, s, 21600); } catch (_) {}
  sheet(LOOKUP_TAB, ['Key', 'Data', 'Saved']).appendRow([key, s, new Date()]);
}

function strip(h) {
  return String(h || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&#(\d+);/g, (m, c) => String.fromCharCode(+c)).replace(/\s+/g, ' ').trim();
}
// Returns the inner HTML of the element that starts at index i (balances nested tags of the same name)
function takeEl(html, i, tag) {
  const open = new RegExp('<' + tag + '\\b|</' + tag + '>', 'gi');
  open.lastIndex = html.indexOf('>', i) + 1;
  const startInner = open.lastIndex;
  let depth = 1, m;
  while ((m = open.exec(html))) {
    if (m[0].charAt(1) === '/') { depth--; if (!depth) return html.slice(startInner, m.index); }
    else depth++;
  }
  return html.slice(startInner, startInner + 400);
}
function firstClass(html, cls, tag) {
  const re = new RegExp('<' + (tag || 'span') + '[^>]*class="' + cls + '"[^>]*>', 'i');
  const m = re.exec(html);
  return m ? strip(takeEl(html, m.index, tag || 'span')) : '';
}
function allClass(html, cls, tag, max) {
  const re = new RegExp('<' + (tag || 'span') + '[^>]*class="' + cls + '"[^>]*>', 'gi');
  const outA = []; let m;
  while ((m = re.exec(html)) && outA.length < (max || 99)) outA.push(strip(takeEl(html, m.index, tag || 'span')));
  return outA;
}

function oxford(q) {
  q = q.toLowerCase().trim().replace(/[^a-z' -]/g, '');
  if (!q) throw new Error('Empty word');
  const key = 'ox:' + q, hit = lookupSheetGet(key);
  if (hit) return hit;
  const url = 'https://www.oxfordlearnersdictionaries.com/search/english/direct/?q=' + encodeURIComponent(q);
  const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': UA, 'Accept-Language': 'en-GB,en;q=0.9' } });
  const html = r.getContentText();
  if (r.getResponseCode() >= 400 || html.indexOf('class="headword"') < 0) throw new Error('Oxford page not available (' + r.getResponseCode() + ')');
  const entry = {
    source: 'Oxford Learner\'s Dictionaries',
    headword: firstClass(html, 'headword', 'h1'),
    pos: firstClass(html, 'pos'),
    phonBr: (/<div class="phons_br"[\s\S]*?<span class="phon">([\s\S]*?)<\/span>/.exec(html) || [])[1] || '',
    phonUs: (/<div class="phons_n_am"[\s\S]*?<span class="phon">([\s\S]*?)<\/span>/.exec(html) || [])[1] || '',
    audio: (/data-src-mp3="([^"]+)"/.exec(html) || [])[1] || '',
    senses: []
  };
  entry.phonBr = strip(entry.phonBr); entry.phonUs = strip(entry.phonUs);
  const re = /<li class="sense"[^>]*>/g; let m;
  while ((m = re.exec(html)) && entry.senses.length < 8) {
    const li = takeEl(html, m.index, 'li');
    const def = firstClass(li, 'def');
    if (!def) continue;
    const cefr = (/cefr="([a-c][12])"/i.exec(m[0]) || [])[1] || '';
    entry.senses.push({ def: def, cefr: cefr.toUpperCase(), ex: allClass(li, 'x', 'span', 2) });
  }
  const pageUrl = (/<link rel="canonical" href="([^"]+)"/.exec(html) || [])[1];
  entry.url = pageUrl || url;
  if (entry.senses.length) lookupSheetPut(key, entry);
  return entry;
}

function phrase(q, context) {
  q = q.replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!q) throw new Error('Empty phrase');
  const key = 'ph:' + q.toLowerCase() + '|' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, context.slice(0, 400))).slice(0, 10);
  const hit = lookupSheetGet(key);
  if (hit) return hit;
  const prompt = [
    'Word or phrase: "' + q + '"',
    context ? 'Sentence it appears in: "' + context.slice(0, 400) + '"' : '',
    'Explain it for an IELTS learner (B1-C1), in the style of the Oxford Collocations Dictionary. Return JSON:',
    '{"phrase":"' + q + '","kind":"word|collocation|phrasal verb|idiom|fixed phrase","pos":"","meaning":"simple English meaning as used in the sentence","register":"neutral|formal|informal",',
    '"collocations":[{"pattern":"e.g. ADJ + decision","items":["difficult","major","final"]}],"synonyms":["..."],"examples":["2 natural example sentences"],"ielts_tip":"one short tip on using it in IELTS writing/speaking"}',
    'Give 3-6 collocation groups with the most frequent, natural collocates. Reply with JSON only.'
  ].join('\n');
  const r = aiAll([{ system: 'You are a lexicographer for learner dictionaries and an IELTS expert.', prompt: prompt, max: 2000 }])[0];
  if (r._error) throw new Error(r._error);
  r.source = 'AI (' + provider().name + ') in Oxford Collocations style';
  lookupSheetPut(key, r);
  return r;
}
