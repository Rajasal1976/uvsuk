// Application tracker: a simple table per tab (Direct client, Outsourced, UK immigration).
// The questions (columns) on each tab can be renamed, reordered, added or removed in the back office.
//
// Kept in the office store:
//   tracker/tabs           [{ id, name, columns: [{ id, label, type, options? }] }]
//   tracker/rows/<tabId>   [{ id, values: { <columnId>: '…' }, done, created, updated, by }]
// Each row is saved on its own, so Raj and Sunita can add rows at the same time without losing each other's.
const clean = (v, max = 500) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, max);
const newId = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const err = (message, status = 400) => Object.assign(new Error(message), { status });

export const TYPES = ['text', 'date', 'choice', 'number', 'notes'];

const col = (id, label, type = 'text', options) => ({ id, label, type, ...(options ? { options } : {}) });
const DIRECT = [
  col('date', 'Date', 'date'),
  col('client', 'Client name'),
  col('country', 'Country'),
  col('service', 'Service'),
  col('submitted', 'Date submitted', 'date'),
  col('dueOut', 'Due out date', 'date'),
  col('postCollect', 'Post or collect', 'choice', ['Post', 'Collect']),
];
export const DEFAULT_TABS = [
  { id: 'direct', name: 'Direct client', columns: DIRECT },
  { id: 'outsourced', name: 'Outsourced', columns: [...DIRECT, col('outsourcedTo', 'Outsourced to')] },
  { id: 'ukimm', name: 'UK immigration', columns: [col('date', 'Date', 'date'), col('name', 'Client name'), col('applyingFor', 'Applying for'), col('completed', 'Date completed', 'date')] },
];

export async function readTabs(store) {
  const saved = await store.get('tracker/tabs', { type: 'json' });
  if (!(Array.isArray(saved) && saved.length)) return DEFAULT_TABS;
  // Client name was added after the tracker went live: put it on Direct client and Outsourced once
  let changed = false;
  for (const t of saved) {
    if (t.id === 'ukimm' && !t.nameAdded) {
      const n = t.columns.find((c) => c.id === 'name' && c.label === 'Name');
      if (n) n.label = 'Client name';
      t.nameAdded = true; changed = true;
      continue;
    }
    if (!['direct', 'outsourced'].includes(t.id) || t.nameAdded) continue;
    if (!t.columns.some((c) => c.id === 'client' || /name/i.test(c.label))) t.columns.splice(t.columns[0]?.type === 'date' ? 1 : 0, 0, col('client', 'Client name'));
    t.nameAdded = true; changed = true;
  }
  if (changed) await store.setJSON('tracker/tabs', saved);
  return saved;
}
const readRows = async (store, tabId) => (await store.get(`tracker/rows/${tabId}`, { type: 'json' })) || [];
const knownTab = async (store, tabId) => { if (!(await readTabs(store)).some((t) => t.id === tabId)) throw err('Tab not found', 404); };

export async function readTracker(store) {
  const tabs = await readTabs(store);
  const rows = Object.fromEntries(await Promise.all(tabs.map(async (t) => [t.id, await readRows(store, t.id)])));
  return { tabs, rows, types: TYPES };
}

function tidyColumns(input) {
  if (!Array.isArray(input) || !input.length) throw err('Each tab needs at least one question.');
  if (input.length > 30) throw err('That’s a lot of questions: 30 per tab at most.');
  const seen = new Set();
  return input.map((c) => {
    const label = clean(c.label, 60);
    if (!label) throw err('Every question needs a name.');
    let id = /^[a-z][a-zA-Z0-9]{0,30}$/.test(c.id || '') ? c.id : newId('q');
    if (seen.has(id)) id = newId('q');
    seen.add(id);
    const type = TYPES.includes(c.type) ? c.type : 'text';
    const options = type === 'choice' ? [...new Set((Array.isArray(c.options) ? c.options : String(c.options || '').split(',')).map((o) => clean(o, 60)).filter(Boolean))].slice(0, 20) : undefined;
    if (type === 'choice' && !options.length) throw err(`Add the choices for “${label}”, separated by commas (for example: Post, Collect).`);
    return col(id, label, type, options);
  });
}

// Save one tab's name and questions (or add a new tab when there's no id)
export async function saveTab(store, input) {
  const tabs = await readTabs(store);
  const name = clean(input.name, 40);
  if (!name) throw err('Give the tab a name.');
  const columns = tidyColumns(input.columns);
  let tab = tabs.find((t) => t.id === input.id);
  if (tab) Object.assign(tab, { name, columns });
  else {
    if (tabs.length >= 10) throw err('10 tabs at most.');
    tab = { id: newId('t'), name, columns };
    tabs.push(tab);
  }
  await store.setJSON('tracker/tabs', tabs);
  return { tab, tabs };
}

// Removes a tab only once it has no rows left, so nothing is lost by accident
export async function deleteTab(store, id) {
  const tabs = await readTabs(store);
  if (!tabs.some((t) => t.id === id)) throw err('Tab not found', 404);
  if (tabs.length <= 1) throw err('Keep at least one tab.');
  if ((await readRows(store, id)).length) throw err('Delete the rows on this tab first.');
  const left = tabs.filter((t) => t.id !== id);
  await store.setJSON('tracker/tabs', left);
  await store.delete(`tracker/rows/${id}`).catch(() => {});
  return { tabs: left };
}

export async function saveRow(store, input, user) {
  const tabs = await readTabs(store);
  const tab = tabs.find((t) => t.id === input.tab);
  if (!tab) throw err('Tab not found', 404);
  const values = {};
  for (const c of tab.columns) {
    let v = clean(input.values?.[c.id], c.type === 'notes' ? 3000 : 300);
    if (c.type === 'date' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) v = '';
    if (c.type === 'number' && v && !/^-?\d+(\.\d+)?$/.test(v.replace(/[,£\s]/g, ''))) throw err(`“${c.label}” should be a number.`);
    if (v) values[c.id] = v;
  }
  if (!Object.keys(values).length) throw err('Fill in at least one box.');
  const rows = await readRows(store, tab.id);
  const now = new Date().toISOString();
  let row;
  if (input.id) {
    row = rows.find((r) => r.id === input.id);
    if (!row) throw err('That row has been deleted.', 404);
    // keep answers to questions that have since been removed, in case the question comes back
    row.values = { ...Object.fromEntries(Object.entries(row.values || {}).filter(([k]) => !tab.columns.some((c) => c.id === k))), ...values };
    if ('done' in input) row.done = !!input.done;
    row.updated = now;
  } else {
    if (rows.length >= 20000) throw err('This tab is full. Delete some old rows first.');
    row = { id: newId('r'), values, done: !!input.done, created: now, updated: now, by: clean(user, 40) };
    rows.unshift(row);
  }
  await store.setJSON(`tracker/rows/${tab.id}`, rows);
  return { row };
}

export async function setRowDone(store, tabId, id, done) {
  await knownTab(store, tabId);
  const rows = await readRows(store, tabId);
  const row = rows.find((r) => r.id === id);
  if (!row) throw err('That row has been deleted.', 404);
  row.done = !!done; row.updated = new Date().toISOString();
  await store.setJSON(`tracker/rows/${tabId}`, rows);
  return { row };
}

export async function deleteRow(store, tabId, id) {
  await knownTab(store, tabId);
  const rows = await readRows(store, tabId);
  await store.setJSON(`tracker/rows/${tabId}`, rows.filter((r) => r.id !== id));
  return { ok: true };
}
