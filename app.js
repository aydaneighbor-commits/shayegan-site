// SHAYEGAN: renders the catalog and news from data files.
// Entries are metadata plus official-source notes; no media files
// are served by this page.

function fallbackSVG(seed, item, section) {
  const palettes = [["#fcee0a", "#ff2e88"], ["#00e5ff", "#8b3dff"], ["#ff7e5f", "#ff2e88"], ["#ffc46b", "#5a1fb8"]];
  const [c1, c2] = palettes[seed % palettes.length];
  const gid = "fb" + seed + section.replace(/[^a-z]/gi, "");
  const initial = (item.title || "?").trim().charAt(0).toUpperCase();
  const label = (item.title || "").toUpperCase();
  return `<svg class="poster-fallback" viewBox="0 0 400 300" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs><linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1d0b3d"/><stop offset="1" stop-color="#0a0618"/>
    </linearGradient></defs>
    <rect width="400" height="300" fill="url(#${gid})"/>
    <g stroke="${c1}" stroke-width="2" opacity=".5">
      <path d="M-40 300 L180 0 M20 300 L240 0 M80 300 L300 0 M140 300 L360 0 M200 300 L420 0"/>
    </g>
    <g stroke="${c2}" stroke-width="1" opacity=".45">
      <path d="M0 60 H400 M0 120 H400 M0 180 H400 M0 240 H400"/>
    </g>
    <polygon points="200,52 262,88 262,160 200,196 138,160 138,88" fill="rgba(10,6,24,.72)" stroke="${c1}" stroke-width="3" stroke-linejoin="round"/>
    <text x="200" y="152" text-anchor="middle" fill="${c1}" font-family="Anton, sans-serif" font-size="72">${initial}</text>
    <text x="200" y="272" text-anchor="middle" fill="#f3eaff" font-family="monospace" font-size="13" letter-spacing="2" textLength="340" lengthAdjust="spacingAndGlyphs">${label}</text>
  </svg>`;
}

function posterBlock(item, i, section) {
  const wide = section === "games" || section === "apps";
  const hasMedia = Boolean(item.poster || item.icon);
  const cls = (wide ? "poster-wrap poster-wide" : "poster-wrap poster-portrait") +
    (item.icon && !item.poster ? " app-icon-wrap" : "");
  // Fallback pattern stays hidden behind real media and is only revealed
  // if the hotlinked poster/logo fails to load.
  const reveal = "this.parentElement.querySelector('.poster-fallback').removeAttribute('hidden');this.remove()";
  const img = item.poster
    ? `<img class="poster-img" width="${wide ? 640 : 400}" height="${wide ? 360 : 600}" src="${item.poster}" alt="${item.title} poster" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="${reveal}">`
    : item.icon
    ? `<img class="poster-img app-icon-img" width="400" height="300" src="${item.icon}" alt="${item.title} logo" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="${reveal}">`
    : "";
  const fallback = fallbackSVG(i + 1, item, section)
    .replace('class="poster-fallback"', `class="poster-fallback"${hasMedia ? " hidden" : ""}`);
  return `<div class="${cls}">${fallback}${img}</div>`;
}

const WL_KEY = "shayegan-watchlist-v1";
function loadWatchlist() {
  try { return JSON.parse(localStorage.getItem(WL_KEY)) || []; } catch (e) { return []; }
}
function saveWatchlist(list) {
  try { localStorage.setItem(WL_KEY, JSON.stringify(list)); } catch (e) {}
}
let watchlist = loadWatchlist();
const inWatchlist = (title) => watchlist.some((w) => w.title === title);

function card(item, i, section) {
  const el = document.createElement("article");
  el.className = "card catalog-card";
  el.dataset.section = section;
  el.dataset.title = item.title;
  el.dataset.year = item.year || "";
  el.dataset.order = String(i);
  el.dataset.search = (item.title + " " + (item.year || "") + " " + (item.genres || []).join(" ") + " " + item.description + " " + (item.pick || "")).toLowerCase();
  // Downloads render ONLY for the creator's own works. Entries without
  // license "own-work" never get a download button, whatever URL they carry.
  const dl = (item.license === "own-work" && item.download_url)
    ? `<p><a class="btn primary" href="${item.download_url}" download>Download film</a></p>` : "";
  const year = item.year ? ` <span class="card-year">(${item.year})</span>` : "";
  const chips = (item.genres || []).map((g) =>
    `<button type="button" class="genre-chip" data-genre="${g}">${g}</button>`).join("");
  const pick = item.pick ? `<p class="card-pick">${item.pick}</p>` : "";
  const imdb = item.imdb ? `<a class="btn imdb-btn" href="${item.imdb}" target="_blank" rel="noopener" aria-label="${item.title} on IMDb (opens in a new tab)">IMDb ↗</a>` : "";
  const official = item.official_url ? `<a class="btn official-btn" href="${item.official_url}" target="_blank" rel="noopener" aria-label="${item.title} ${item.official_label || "official site"} (opens in a new tab)">${item.official_label || "Official site"} ↗</a>` : "";
  el.innerHTML = `${posterBlock(item, i, section)}
    <h3>${item.title}${year}</h3>
    <p>${item.description}</p>${pick}
    <div class="chip-row">${chips}</div>
    <p class="card-note">${item.note}</p>
    <p class="card-actions"><button type="button" class="btn watchlist-btn" aria-pressed="${inWatchlist(item.title)}">${inWatchlist(item.title) ? "✓ On watchlist" : "+ Add to watchlist"}</button>${imdb}${official}</p>${dl}`;
  el.querySelector(".watchlist-btn").addEventListener("click", () => toggleWatchlist(item.title, section));
  el.querySelectorAll(".genre-chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      const input = document.getElementById("catalog-search");
      input.value = chip.dataset.genre;
      activeGenre = "";
      document.querySelectorAll("[data-genre-filter]").forEach((b) => b.classList.remove("active"));
      applyCatalogFilter();
      document.getElementById("start").scrollIntoView({ behavior: "smooth" });
    }));
  return el;
}

function toggleWatchlist(title, section) {
  if (inWatchlist(title)) watchlist = watchlist.filter((w) => w.title !== title);
  else watchlist.push({ title, section });
  saveWatchlist(watchlist);
  renderWatchlist();
  document.querySelectorAll(".catalog-card").forEach((c) => {
    if (c.dataset.title === title) {
      const btn = c.querySelector(".watchlist-btn");
      const on = inWatchlist(title);
      btn.textContent = on ? "✓ On watchlist" : "+ Add to watchlist";
      btn.setAttribute("aria-pressed", String(on));
    }
  });
}

function renderWatchlist() {
  const list = document.getElementById("watchlist-list");
  const empty = document.getElementById("watchlist-empty");
  if (!list) return;
  list.innerHTML = "";
  watchlist.forEach((w) => {
    const row = document.createElement("div");
    row.className = "watchlist-row";
    const label = document.createElement("span");
    label.textContent = w.title + " ";
    const tag = document.createElement("span");
    tag.className = "badge";
    tag.textContent = w.section;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn remove-btn";
    btn.textContent = "Remove";
    btn.setAttribute("aria-label", "Remove " + w.title + " from watchlist");
    btn.addEventListener("click", () => toggleWatchlist(w.title, w.section));
    label.appendChild(tag);
    row.appendChild(label);
    row.appendChild(btn);
    list.appendChild(row);
  });
  if (empty) empty.hidden = watchlist.length > 0;
  ["watchlist-count", "nav-watchlist-count", "stat-watchlist"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(watchlist.length);
  });
}

const PAGE_SIZE = 8;
const SECTION_DEFS = [
  { name: "movies", gridId: "movie-grid", offset: 0, label: "Movies" },
  { name: "series", gridId: "series-grid", offset: 2, label: "Series & Anime" },
  { name: "games", gridId: "game-grid", offset: 4, label: "Games" },
  { name: "apps", gridId: "app-grid", offset: 6, label: "Apps & Tools" },
];
// Full catalog stays in memory (scalable to ~10k entries); only one
// page per section is rendered into the DOM at a time.
let catalogEntries = { movies: [], series: [], games: [], apps: [] };
let visibleCounts = { movies: PAGE_SIZE, series: PAGE_SIZE, games: PAGE_SIZE, apps: PAGE_SIZE };
let activeFilter = "all";
let activeSort = "featured";
let activeGenre = "";

function entrySearchText(item) {
  return (item.title + " " + (item.year || "") + " " + (item.genres || []).join(" ") +
    " " + (item.description || "") + " " + (item.pick || "")).toLowerCase();
}
function matchingEntries(sectionName) {
  if (activeFilter !== "all" && activeFilter !== sectionName) return [];
  const input = document.getElementById("catalog-search");
  const q = ((input && input.value) || "").trim().toLowerCase();
  const genre = activeGenre.toLowerCase();
  const matches = (catalogEntries[sectionName] || []).filter((entry) =>
    (!q || entry.search.includes(q)) && (!genre || entry.search.includes(genre)));
  if (activeSort === "title") matches.sort((a, b) => a.item.title.localeCompare(b.item.title));
  else if (activeSort === "year-desc") matches.sort((a, b) => (Number(b.item.year) || 0) - (Number(a.item.year) || 0));
  else if (activeSort === "year-asc") matches.sort((a, b) => (Number(a.item.year) || 9999) - (Number(b.item.year) || 9999));
  else matches.sort((a, b) => a.order - b.order);
  return matches;
}
function ensureShowMoreControls(def) {
  const grid = document.getElementById(def.gridId);
  if (!grid) return null;
  let row = document.querySelector(`[data-show-more-for="${def.gridId}"]`);
  if (row) return row;
  row = document.createElement("div");
  row.className = "show-more-row";
  row.dataset.showMoreFor = def.gridId;
  row.innerHTML = `<button type="button" class="btn show-more-btn" data-show-more="${def.name}"></button>` +
    `<button type="button" class="btn show-less-btn" data-show-less="${def.name}" hidden>Show less</button>`;
  grid.after(row);
  row.querySelector("[data-show-more]").addEventListener("click", () => {
    visibleCounts[def.name] += PAGE_SIZE;
    renderCatalog(false);
  });
  row.querySelector("[data-show-less]").addEventListener("click", () => {
    visibleCounts[def.name] = PAGE_SIZE;
    renderCatalog(false);
    const section = document.getElementById(def.name);
    if (section) section.scrollIntoView({ behavior: "smooth" });
  });
  return row;
}
function renderCatalog(resetPagination) {
  if (resetPagination) {
    SECTION_DEFS.forEach((def) => { visibleCounts[def.name] = PAGE_SIZE; });
  }
  let rendered = 0;
  let matchingTotal = 0;
  SECTION_DEFS.forEach((def) => {
    const grid = document.getElementById(def.gridId);
    if (!grid) return;
    const matches = matchingEntries(def.name);
    matchingTotal += matches.length;
    const slice = matches.slice(0, visibleCounts[def.name]);
    rendered += slice.length;
    grid.innerHTML = "";
    slice.forEach((entry) => grid.appendChild(card(entry.item, entry.order + def.offset, def.name)));
    const note = document.querySelector(`.no-matches[data-for="${def.gridId}"]`);
    if (note) note.hidden = matches.length > 0;
    const row = ensureShowMoreControls(def);
    if (row) {
      const remaining = matches.length - slice.length;
      const moreBtn = row.querySelector("[data-show-more]");
      const lessBtn = row.querySelector("[data-show-less]");
      moreBtn.hidden = remaining <= 0;
      moreBtn.textContent = `Show more (${remaining} remaining)`;
      moreBtn.setAttribute("aria-label", `Show more ${def.label} picks, ${remaining} remaining`);
      lessBtn.hidden = visibleCounts[def.name] <= PAGE_SIZE;
      row.hidden = remaining <= 0 && visibleCounts[def.name] <= PAGE_SIZE;
    }
  });
  document.querySelectorAll(".catalog-section").forEach((sec) => {
    sec.hidden = activeFilter !== "all" && sec.dataset.section !== activeFilter;
  });
  const input = document.getElementById("catalog-search");
  const q = ((input && input.value) || "").trim();
  const filtered = Boolean(q || activeFilter !== "all" || activeGenre);
  const status = document.getElementById("search-status");
  if (status) {
    status.textContent = rendered >= matchingTotal
      ? (filtered ? `Showing ${rendered} of ${matchingTotal} matching picks.` : `Showing all ${matchingTotal} picks.`)
      : `Showing ${rendered} of ${matchingTotal} ${filtered ? "matching " : ""}picks — use Show more to load the rest.`;
  }
}
function applyCatalogFilter() { renderCatalog(true); }
function applyCatalogSort() { renderCatalog(true); }

function renderFeatured(all) {
  const box = document.getElementById("featured-pick");
  if (!box || !all.length) return;
  const now = new Date();
  const day = Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000);
  const pick = all[day % all.length];
  box.innerHTML = `<p class="featured-kicker">Featured pick of the day</p>
    <h3>${pick.title}${pick.year ? ` <span class="card-year">(${pick.year})</span>` : ""}</h3>
    <p>${pick.description}</p>
    <p class="card-note">${(pick.genres || []).join(" · ")} — find it in the ${pick.sectionLabel} section below.${pick.imdb ? ` <a href="${pick.imdb}" target="_blank" rel="noopener">IMDb ↗</a>` : ""}</p>`;
}

async function load() {
  // Fetch catalog + news in parallel; versioned URLs, normal HTTP cache
  const catalogPromise = fetch("data/catalog.json?v=20261225a")
    .then((r) => r.json())
    .catch((e) => { console.warn("catalog load failed", e); return null; });
  const newsPromise = fetch("data/news.json?v=20261224a")
    .then((r) => r.json())
    .catch((e) => { console.warn("news load failed", e); return null; });

  const data = await catalogPromise;
  if (data) {
    const all = [];
    let catalogCount = 0;
    SECTION_DEFS.forEach((def) => {
      const items = data[def.name] || [];
      catalogEntries[def.name] = items.map((item, i) => ({
        item, order: i, search: entrySearchText(item),
      }));
      items.forEach((item) => all.push({ ...item, sectionLabel: def.label }));
      catalogCount += items.length;
    });
    const ag = document.getElementById("ai-film-grid");
    const aiFilms = data.ai_films || [];
    let aiVisible = PAGE_SIZE;
    const renderAiFilms = () => {
      ag.innerHTML = "";
      aiFilms.slice(0, aiVisible).forEach((f, i) => ag.appendChild(card(f, i + 8, "movies")));
      let row = document.querySelector('[data-show-more-for="ai-film-grid"]');
      if (aiFilms.length > PAGE_SIZE) {
        if (!row) {
          row = document.createElement("div");
          row.className = "show-more-row";
          row.dataset.showMoreFor = "ai-film-grid";
          row.innerHTML = `<button type="button" class="btn show-more-btn"></button>`;
          ag.after(row);
          row.querySelector("button").addEventListener("click", () => { aiVisible += PAGE_SIZE; renderAiFilms(); });
        }
        const remaining = aiFilms.length - Math.min(aiVisible, aiFilms.length);
        row.hidden = remaining <= 0;
        row.querySelector("button").textContent = `Show more (${remaining} remaining)`;
      } else if (row) row.hidden = true;
    };
    renderAiFilms();
    if (aiFilms.length) document.getElementById("ai-film-empty").remove();
    const stat = document.getElementById("stat-catalog");
    if (stat) stat.textContent = String(catalogCount);
    renderFeatured(all);
  }

  const news = await newsPromise;
  if (news) {
    const list = document.getElementById("news-list");
    if (!news.items.length) {
      list.innerHTML = `<div class="news-item">No curated stories yet — check back soon for AI and gaming news.</div>`;
    } else {
      news.items.forEach((n) => {
        const d = document.createElement("article");
        d.className = "news-item";
        d.dataset.category = n.category;
        const src = n.url ? ` · <a href="${n.url}" target="_blank" rel="noopener">${n.source || "Source"}</a>` : "";
        d.innerHTML = `<strong>${n.title}</strong><br><span class="news-meta">${n.category} · ${n.event_date || n.date || ""}${src}</span><p>${n.summary}</p>`;
        list.appendChild(d);
      });
    }
    const stat = document.getElementById("stat-news");
    if (stat) stat.textContent = String(news.items.length);
    const updated = document.getElementById("news-updated");
    if (updated && news.updated) {
      const d = new Date(news.updated + "T00:00:00Z");
      updated.textContent = isNaN(d) ? news.updated : d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
    }
  }
  renderWatchlist();
  applyCatalogFilter();
}

document.getElementById("catalog-search").addEventListener("input", applyCatalogFilter);
document.querySelectorAll("[data-filter]").forEach((btn) =>
  btn.addEventListener("click", () => {
    activeFilter = btn.dataset.filter;
    document.querySelectorAll("[data-filter]").forEach((b) =>
      b.classList.toggle("active", b === btn));
    applyCatalogFilter();
  }));
document.querySelectorAll("[data-news-filter]").forEach((btn) =>
  btn.addEventListener("click", () => {
    const f = btn.dataset.newsFilter;
    document.querySelectorAll("[data-news-filter]").forEach((b) =>
      b.classList.toggle("active", b === btn));
    document.querySelectorAll(".news-item").forEach((item) => {
      item.hidden = f !== "all" && item.dataset.category !== f;
    });
  }));

const sortSelect = document.getElementById("catalog-sort");
if (sortSelect) sortSelect.addEventListener("change", () => {
  activeSort = sortSelect.value;
  applyCatalogSort();
});
document.querySelectorAll("[data-genre-filter]").forEach((btn) =>
  btn.addEventListener("click", () => {
    const g = btn.dataset.genreFilter;
    activeGenre = activeGenre === g ? "" : g;
    document.querySelectorAll("[data-genre-filter]").forEach((b) =>
      b.classList.toggle("active", b.dataset.genreFilter === activeGenre));
    applyCatalogFilter();
  }));
const wlCopy = document.getElementById("watchlist-copy");
if (wlCopy) wlCopy.addEventListener("click", async () => {
  const status = document.getElementById("watchlist-status");
  if (!watchlist.length) { if (status) status.textContent = "Watchlist is empty."; return; }
  const text = "My Shayegan watchlist:\n" + watchlist.map((w) => "- " + w.title + " (" + w.section + ")").join("\n");
  try {
    await navigator.clipboard.writeText(text);
    if (status) status.textContent = "Copied " + watchlist.length + " pick(s).";
  } catch (e) {
    if (status) status.textContent = text;
  }
});
const wlClear = document.getElementById("watchlist-clear");
if (wlClear) wlClear.addEventListener("click", () => {
  watchlist = [];
  saveWatchlist(watchlist);
  renderWatchlist();
  document.querySelectorAll(".catalog-card .watchlist-btn").forEach((btn) => {
    btn.textContent = "+ Add to watchlist";
    btn.setAttribute("aria-pressed", "false");
  });
  const status = document.getElementById("watchlist-status");
  if (status) status.textContent = "Watchlist cleared.";
});
load();

// ===== Code-only motion: scroll reveal, parallax, progress, card tilt =====
(function () {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Scroll reveal with stagger
  const targets = document.querySelectorAll(".block, .card, .news-item, .empty, .account-box");
  targets.forEach((el, i) => {
    el.classList.add("reveal");
    el.style.transitionDelay = ((i % 4) * 70) + "ms";
  });
  if ("IntersectionObserver" in window && !reduce) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
      });
    }, { threshold: 0.12 });
    targets.forEach((el) => io.observe(el));
  } else {
    targets.forEach((el) => el.classList.add("in"));
  }

  // Parallax hero + scroll progress (rAF-throttled)
  const art = document.querySelector(".hero-art");
  const heroText = document.querySelector(".hero h1");
  const bar = document.getElementById("progress");
  let ticking = false;
  function onScroll() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      const y = window.scrollY;
      if (!reduce && art && y < window.innerHeight * 1.2) {
        art.style.transform = "translateY(" + (y * 0.28) + "px) scale(1.06)";
        if (heroText) heroText.style.transform = "translateY(" + (y * -0.08) + "px)";
      }
      if (bar) {
        const max = document.documentElement.scrollHeight - window.innerHeight;
        bar.style.transform = "scaleX(" + (max > 0 ? y / max : 0) + ")";
      }
      ticking = false;
    });
  }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  // Card tilt on fine pointers
  if (window.matchMedia("(pointer: fine)").matches && !reduce) {
    document.querySelectorAll(".card:not(.sealed)").forEach((card) => {
      card.addEventListener("mousemove", (ev) => {
        const r = card.getBoundingClientRect();
        const rx = ((ev.clientY - r.top) / r.height - 0.5) * -7;
        const ry = ((ev.clientX - r.left) / r.width - 0.5) * 7;
        card.classList.add("tilting");
        card.style.transform = "perspective(700px) rotateX(" + rx + "deg) rotateY(" + ry + "deg) translateY(-2px)";
      });
      card.addEventListener("mouseleave", () => {
        card.classList.remove("tilting");
        card.style.transform = "";
      });
    });
  }
})();

// ===== Active nav state + back to top =====
(function () {
  const links = [...document.querySelectorAll("nav a[href^='#']")];
  const byId = {};
  links.forEach((a) => { byId[a.getAttribute("href").slice(1)] = a; });
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (e.isIntersecting && byId[e.target.id]) {
          links.forEach((a) => a.classList.toggle("active", a === byId[e.target.id]));
        }
      });
    }, { rootMargin: "-40% 0px -55% 0px" });
    document.querySelectorAll("section[id]").forEach((s) => io.observe(s));
  }
  const top = document.getElementById("back-to-top");
  if (top) {
    window.addEventListener("scroll", () => { top.hidden = window.scrollY < 600; }, { passive: true });
    top.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
  }
})();

// ===== Side rail dots + cursor glow (2026-12-19) =====
(function () {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const dots = [...document.querySelectorAll(".rail-dots a[href^='#']")];
  if (dots.length && "IntersectionObserver" in window) {
    const byId = {};
    dots.forEach((a) => { byId[a.getAttribute("href").slice(1)] = a; });
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (e.isIntersecting && byId[e.target.id]) {
          dots.forEach((a) => a.classList.toggle("active", a === byId[e.target.id]));
        }
      });
    }, { rootMargin: "-40% 0px -55% 0px" });
    document.querySelectorAll("section[id]").forEach((s) => io.observe(s));
  }

  const glow = document.getElementById("cursor-glow");
  if (glow && !reduce && window.matchMedia("(pointer: fine)").matches) {
    let tx = -600, ty = -600, x = tx, y = ty, raf = null;
    function step() {
      x += (tx - x) * 0.12;
      y += (ty - y) * 0.12;
      glow.style.transform = "translate3d(" + x + "px," + y + "px,0) translate(-50%,-50%)";
      if (Math.abs(tx - x) > 0.5 || Math.abs(ty - y) > 0.5) {
        raf = requestAnimationFrame(step);
      } else {
        raf = null;
      }
    }
    window.addEventListener("mousemove", (ev) => {
      tx = ev.clientX; ty = ev.clientY;
      glow.style.opacity = "1";
      if (!raf) raf = requestAnimationFrame(step);
    }, { passive: true });
    document.documentElement.addEventListener("mouseleave", () => { glow.style.opacity = "0"; });
  }
})();

// ===== Pause animations while off-screen (2026-12-19 perf) =====
(function () {
  if (!("IntersectionObserver" in window)) return;
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      e.target.classList.toggle("anim-paused", !e.isIntersecting);
    });
  }, { rootMargin: "80px 0px" });
  document.querySelectorAll(".hero, .ticker, .rail-right").forEach((el) => io.observe(el));
})();
