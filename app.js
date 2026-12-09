// SHAYEGAN: renders the catalog and news from data files.
// Entries are metadata plus official-source notes; no media files
// are served by this page.

function posterSVG(seed, label) {
  const skies = [["#ff7e5f", "#8c1eff"], ["#ff2e88", "#5a1fb8"], ["#fcee0a", "#ff2975"], ["#00e5ff", "#8b3dff"], ["#ffc46b", "#ff2e88"]];
  const [c1, c2] = skies[seed % skies.length];
  const gid = "pg" + seed;
  const sunX = 130 + (seed * 53) % 140;
  const win = (x, y) => `<rect x="${x}" y="${y}" width="5" height="5"/>`;
  return `<svg class="poster" viewBox="0 0 400 150" role="img" aria-label="${label} artwork">
    <defs>
      <linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#0a0618"/><stop offset="0.6" stop-color="#1d0b3d"/><stop offset="1" stop-color="#3b0f4f"/>
      </linearGradient>
      <linearGradient id="${gid}s" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#fff6a5"/><stop offset="0.35" stop-color="#ffc46b"/><stop offset="0.65" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/>
      </linearGradient>
      <mask id="${gid}m">
        <circle cx="${sunX}" cy="70" r="38" fill="#ffffff"/>
        <g fill="#000000">
          <rect x="${sunX - 43}" y="82" width="86" height="3"/>
          <rect x="${sunX - 43}" y="91" width="86" height="4"/>
          <rect x="${sunX - 43}" y="101" width="86" height="6"/>
        </g>
      </mask>
    </defs>
    <rect width="400" height="150" fill="url(#${gid})"/>
    <g fill="#ffffff"><circle cx="${30 + seed * 17 % 60}" cy="16" r="1.4"/><circle cx="${300 + seed * 13 % 70}" cy="12" r="1.2"/><circle cx="${180 + seed * 29 % 90}" cy="22" r="1"/></g>
    <path d="M${sunX - 58} 70 A58 10 0 0 1 ${sunX + 58} 70" fill="none" stroke="${c1}" stroke-width="1.4" opacity=".35" transform="rotate(-10 ${sunX} 70)"/>
    <circle cx="${sunX}" cy="70" r="38" fill="url(#${gid}s)" mask="url(#${gid}m)"/>
    <path d="M${sunX - 58} 70 A58 10 0 0 0 ${sunX + 58} 70" fill="none" stroke="${c1}" stroke-width="1.5" opacity=".8" transform="rotate(-10 ${sunX} 70)"/>
    <g fill="#120826">
      <rect x="0" y="104" width="38" height="20"/><rect x="46" y="86" width="24" height="38"/><rect x="78" y="110" width="34" height="14"/>
      <rect x="288" y="92" width="28" height="32"/><rect x="324" y="108" width="22" height="16"/><rect x="354" y="82" width="46" height="42"/>
    </g>
    <g fill="${c1}">${win(54, 96)}${win(54, 108)}${win(296, 102)}${win(362, 92)}${win(362, 106)}</g>
    <g fill="#fcee0a">${win(16, 112)}${win(332, 114)}</g>
    <path d="M368 124 C366 104 370 90 380 78 L384 81 C376 94 374 108 376 124 Z M382 79 C370 66 356 62 344 67 C356 57 374 62 383 74 Z M383 78 C388 64 398 55 400 52 L400 66 C394 69 388 74 385 80 Z" fill="#0a0618"/>
    <rect x="0" y="124" width="400" height="26" fill="#0a0618"/>
    <line x1="0" y1="124" x2="400" y2="124" stroke="${c1}" stroke-width="1.2" opacity=".7"/>
    <text x="14" y="142" fill="#f3eaff" font-family="monospace" font-size="13" letter-spacing="3">${label}</text>
  </svg>`;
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
  el.innerHTML = `${posterSVG(i + 1, item.title.toUpperCase())}
    <h3>${item.title}${year}</h3>
    <p>${item.description}</p>${pick}
    <div class="chip-row">${chips}</div>
    <p class="card-note">${item.note}</p>
    <p class="card-actions"><button type="button" class="btn watchlist-btn" aria-pressed="${inWatchlist(item.title)}">${inWatchlist(item.title) ? "✓ On watchlist" : "+ Add to watchlist"}</button>${imdb}</p>${dl}`;
  el.querySelector(".watchlist-btn").addEventListener("click", () => toggleWatchlist(item.title, section));
  el.querySelectorAll(".genre-chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      const input = document.getElementById("catalog-search");
      input.value = chip.dataset.genre;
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

let activeFilter = "all";
let activeSort = "featured";
let activeGenre = "";
function applyCatalogFilter() {
  const q = (document.getElementById("catalog-search").value || "").trim().toLowerCase();
  let shown = 0, total = 0;
  document.querySelectorAll(".catalog-card").forEach((c) => {
    total++;
    const match = (!q || c.dataset.search.includes(q)) &&
      (!activeGenre || c.dataset.search.includes(activeGenre.toLowerCase())) &&
      (activeFilter === "all" || c.dataset.section === activeFilter);
    c.hidden = !match;
    if (match) shown++;
  });
  document.querySelectorAll(".catalog-section").forEach((sec) => {
    sec.hidden = activeFilter !== "all" && sec.dataset.section !== activeFilter;
  });
  document.querySelectorAll(".no-matches").forEach((note) => {
    const grid = document.getElementById(note.dataset.for);
    const anyVisible = grid && [...grid.children].some((c) => !c.hidden);
    note.hidden = anyVisible;
  });
  const status = document.getElementById("search-status");
  if (status) status.textContent = (q || activeFilter !== "all" || activeGenre)
    ? `Showing ${shown} of ${total} picks.` : `Showing all ${total} picks.`;
}


function applyCatalogSort() {
  document.querySelectorAll(".catalog-section .grid").forEach((grid) => {
    const cards = [...grid.querySelectorAll(".catalog-card")];
    cards.sort((a, b) => {
      if (activeSort === "title") return a.dataset.title.localeCompare(b.dataset.title);
      if (activeSort === "year-desc") return (Number(b.dataset.year) || 0) - (Number(a.dataset.year) || 0);
      if (activeSort === "year-asc") return (Number(a.dataset.year) || 9999) - (Number(b.dataset.year) || 9999);
      return Number(a.dataset.order) - Number(b.dataset.order);
    });
    cards.forEach((c) => grid.appendChild(c));
  });
}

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
  let catalogCount = 0;
  try {
    const res = await fetch("data/catalog.json");
    const data = await res.json();
    const sections = [
      ["movies", data.movies || [], "movie-grid", 0, "Movies"],
      ["series", data.series || [], "series-grid", 2, "Series & Anime"],
      ["games", data.games || [], "game-grid", 4, "Games"],
      ["apps", data.apps || [], "app-grid", 6, "Apps & Tools"],
    ];
    const all = [];
    sections.forEach(([name, items, gridId, offset, label]) => {
      const grid = document.getElementById(gridId);
      items.forEach((item, i) => {
        grid.appendChild(card(item, i + offset, name));
        all.push({ ...item, sectionLabel: label });
      });
      catalogCount += items.length;
    });
    const ag = document.getElementById("ai-film-grid");
    (data.ai_films || []).forEach((f, i) => ag.appendChild(card(f, i + 8, "movies")));
    if ((data.ai_films || []).length) document.getElementById("ai-film-empty").remove();
    const stat = document.getElementById("stat-catalog");
    if (stat) stat.textContent = String(catalogCount);
    renderFeatured(all);
  } catch (e) {
    console.warn("catalog load failed", e);
  }
  try {
    const res = await fetch("data/news.json");
    const news = await res.json();
    const list = document.getElementById("news-list");
    if (!news.items.length) {
      list.innerHTML = `<div class="news-item">No stories in today's drop yet — check back soon for 10 stories across AI and gaming.</div>`;
    } else {
      news.items.forEach((n) => {
        const d = document.createElement("article");
        d.className = "news-item";
        d.dataset.category = n.category;
        const src = n.url ? ` · <a href="${n.url}" target="_blank" rel="noopener">${n.source || "Source"}</a>` : "";
        d.innerHTML = `<strong>${n.title}</strong><br><span class="news-meta">${n.category} · ${n.date}${src}</span><p>${n.summary}</p>`;
        list.appendChild(d);
      });
    }
    const stat = document.getElementById("stat-news");
    if (stat) stat.textContent = String(news.items.length);
  } catch (e) {
    console.warn("news load failed", e);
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
  applyCatalogFilter();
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
        bar.style.width = (max > 0 ? (y / max) * 100 : 0) + "%";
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
