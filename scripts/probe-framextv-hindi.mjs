const API = 'https://api.framextv.tech';
const titles = [
  ['3 Idiots', 20453, 'movie'],
  ['Dangal', 360814, 'movie'],
  ['Inception', 27205, 'movie'],
  ['Breaking Bad S5E16', 1396, 'tv', 5, 16],
];

const providers = (await (await fetch(`${API}/api/providers`)).json()).providers;
console.log('providers:', providers.length);

async function probe(provider, [label, id, type, s, e]) {
  const q = new URLSearchParams({ type, id: String(id), provider: provider.id });
  if (type === 'tv') {
    q.set('season', String(s));
    q.set('episode', String(e));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`${API}/api/stream?${q}`, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body = await response.json();
    const sources = (body.sources ?? []).filter((source) => source.url);
    if (!sources.length) return null;
    const hindi = sources.some((source) =>
      (source.audioTracks ?? []).some((track) => /hindi|hin\b/i.test(track.label || track.language || '')),
    );
    return { label, hindi, streams: sources.length };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const rows = [];
for (const provider of providers) {
  const row = { id: provider.id, name: provider.name, status: provider.status, hindi: 0, total: 0, streams: 0, titles: [] };
  for (const title of titles) {
    const result = await probe(provider, title);
    if (!result) continue;
    row.total += 1;
    row.streams += result.streams;
    if (result.hindi) {
      row.hindi += 1;
      row.titles.push(result.label);
    }
  }
  rows.push(row);
  console.log(`${row.id}: ${row.hindi}/${row.total} hindi, ${row.streams} streams`);
}

rows.sort((a, b) => b.hindi - a.hindi || b.total - a.total);
console.log('\n=== RANKING ===');
for (const row of rows) {
  console.log(`${row.hindi}/${row.total} hindi | ${row.streams} streams | ${row.id} (${row.name}) | ${row.status} | ${row.titles.join(', ')}`);
}
