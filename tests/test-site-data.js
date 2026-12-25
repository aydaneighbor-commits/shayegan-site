// Candidate validation: node tests/test-site-data.js
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'data/catalog.json'), 'utf8'));
const news = JSON.parse(fs.readFileSync(path.join(root, 'data/news.json'), 'utf8'));
const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => { if (ok) { pass++; } else { fail++; console.log('FAIL', name); } };
const allowed = new Set(['baldursgate3.game','www.bandainamcoent.com','www.supergiantgames.com','www.hollowknight.com','www.stardewvalley.net','store.steampowered.com','www.thewitcher.com','www.rockstargames.com','www.celestegame.com','www.minecraft.net','obsidian.md','code.visualstudio.com','www.blender.org','apps.ankiweb.net','bitwarden.com','www.videolan.org','www.firefox.com','telegram.org','www.notion.com','www.spotify.com']);
check('catalog counts 24/24/20/10', catalog.movies.length===24 && catalog.series.length===24 && catalog.games.length===20 && catalog.apps.length===10);
check('movies+series IMDb links', [...catalog.movies,...catalog.series].every(x=>/^https:\/\/www\.imdb\.com\/title\/tt\d+/.test(x.imdb||'')));
for (const sec of ['games','apps']) for (const x of catalog[sec]) {
  let u; try { u = new URL(x.official_url); } catch { u = null; }
  check(`${sec} official_url ${x.title}`, !!u && u.protocol==='https:' && allowed.has(u.hostname) && !!x.official_label);
}
check('news updated present', /^\d{4}-\d{2}-\d{2}$/.test(news.updated));
check('news 5 AI + 5 Gaming', news.items.filter(x=>x.category==='AI').length===5 && news.items.filter(x=>x.category==='Gaming').length===5);
for (const n of news.items) {
  let u; try { u = new URL(n.url); } catch { u = null; }
  check(`news direct https ${n.title}`, !!u && u.protocol==='https:' && !/category|digest/.test(u.pathname));
  check(`news dates ${n.title}`, /^\d{4}-\d{2}-\d{2}$/.test(n.event_date) && /^\d{4}-\d{2}-\d{2}$/.test(n.verified_at) && (n.source_published_at===null || /^\d{4}-\d{2}-\d{2}$/.test(n.source_published_at)));
}
for (const bad of ['news stories today','Ten free tools','Every entry points you','with IMDb links, plus','Join Bronze Free','Go Gold','Join the Inner Circle','Last updated 9 December']) {
  check(`index lacks claim: ${bad}`, !index.includes(bad));
}
check('index planned price TBA x2', (index.match(/Planned · Price TBA/g)||[]).length===2);
check('app renders official_url', app.includes('item.official_url'));
check('app renders news updated from data', app.includes('news-updated') && app.includes('news.updated'));
check('app paginates ai_films', app.includes('ai-film-grid') && app.includes('aiVisible'));
check('index total count 78 consistent', index.includes('78 hand-picked') && index.includes('>78</strong> catalog picks') && index.includes('78 picks, curated news') && !index.includes('44 picks'));
check('catalog total is 78', catalog.movies.length+catalog.series.length+catalog.games.length+catalog.apps.length===78);
console.log(`${pass}/${pass+fail} passed`);
process.exit(fail ? 1 : 0);
