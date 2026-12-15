// Hover over a song (or select multiple songs) and press a keybind: 'Q' adds to the queue,
// 'W' plays it next, and 'E' removes it from the queue.
// Change the keybinds under the profile menu -> "Spotify Queue Manager keybinds"
(function spotifyQueueManager() {
  const VERSION = "1.0.0";
  if (window.__spotifyQueueManager) return; // a second copy of this file is loaded; one is enough
  window.__spotifyQueueManager = VERSION;

  const ACTIONS = [
    { id: "add", label: "Add to queue", key: "q", failed: "add to queue" },
    { id: "next", label: "Play next", key: "w", failed: "play that next" },
    { id: "remove", label: "Remove from queue", key: "e", failed: "remove from queue" },
  ];
  const STORAGE_KEY = "spotifyQueueManager:keys";
  const MENU_LABEL = "Spotify Queue Manager keybinds";
  const QUEUE_ROW = 'li[role="row"][aria-posinset]'; // a row in the queue panel
  const ROW = `[role="row"][aria-rowindex], ${QUEUE_ROW}`; // …or in a playlist, album, search result
  const LIST = '[role="grid"], [role="treegrid"], [role="table"], [role="rowgroup"], [role="listbox"]';
  const SELECTED = '[aria-selected="true"]';

  const notify = (msg, isError) => {
    const show = window.Spicetify?.showNotification;
    if (show) show(msg, isError);
    else console.warn("[spotify-queue-manager]", msg);
  };
  const attempt = (fn) => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };

  // -- Finding the song a row shows --
  const TRACK_URI = /^spotify:(track|episode|local):/;
  const ok = (u) => (typeof u === "string" && TRACK_URI.test(u) ? u : null);

  // 1. The title link, where the row has one (playlists, Liked Songs, search). It is part
  //    of what is on screen, so it can't be out of date.
  const uriFromLink = (row) => {
    const href = row.querySelector('a[href*="/track/"], a[href*="/episode/"]')?.getAttribute("href");
    const m = href?.match(/\/(track|episode)\/([A-Za-z0-9]+)/);
    return m ? `spotify:${m[1]}:${m[2]}` : null;
  };

  // 2. React's data for the row (album pages, local files, the queue panel — rows with no link).
  //
  // React keeps two copies of every component and swaps them on each update. The pointer
  // it leaves on a DOM element can be either copy, so reading props straight off it gives
  // the previous update's data every other time — and Spotify reuses row elements as you
  // scroll, so "previous" means the track that was in that row before. Instead, start at
  // the root of the copy that is on screen and walk down to the element, keeping the path.
  const committedPath = (el) => {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    if (!key) return null;
    let top = el[key];
    for (let i = 0; top.return && i < 100000; i++) top = top.return;
    const root = top.stateNode?.current ?? top;

    const find = (prune) => {
      const path = [root];
      let f = root.child;
      while (f) {
        if (f.stateNode === el) return [...path, f];
        // an element that doesn't contain ours can't lead to it (portals aside — see below)
        const deadEnd = prune && f.stateNode instanceof Element && !f.stateNode.contains(el);
        if (f.child && !deadEnd) {
          path.push(f);
          f = f.child;
          continue;
        }
        while (!f.sibling) {
          f = path.pop();
          if (!f || f === root) return null;
        }
        f = f.sibling;
      }
      return null;
    };
    return find(true) ?? find(false); // second pass covers content rendered through a portal
  };

  // Look through the elements a component renders for a track uri.
  const searchElements = (obj, depth = 0) => {
    if (!obj || typeof obj !== "object" || depth > 15) return null;
    const hit = ok(obj.uri) ?? ok(obj.item?.uri) ?? ok(obj.track?.uri);
    if (hit) return hit;
    const kids = obj.children ?? obj.props?.children;
    for (const kid of Array.isArray(kids) ? kids : kids ? [kids] : []) {
      const r = searchElements(kid?.props ?? kid, depth + 1);
      if (r) return r;
    }
    return obj.props && obj.props !== obj ? searchElements(obj.props, depth + 1) : null;
  };

  // A song is { uri, uid, index }. The uid names one entry in a list: it is what tells two
  // copies of the same song in the queue apart. index is the row's position in its list.
  const text = (v) => (typeof v === "string" && v ? v : null);
  const whole = (v) => (Number.isInteger(v) ? v : null);
  const songFromProps = (p) => {
    for (const o of [p, p?.item, p?.track, p?.children?.props]) {
      if (ok(o?.uri)) return { uri: o.uri, uid: text(o.uid), index: whole(o.index) ?? whole(p.index) };
    }
    return null;
  };

  // What React knows about a row: its song, and the selection of the list it is in.
  const reactInfo = (row) => {
    // Spotify 1.3.4+ no longer hands the uri to the row element; it sits on one of the
    // components wrapped around it. Check those, nearest first, starting inside the row.
    const start = row.querySelector(':scope > [role="presentation"]') ?? row;
    const path = committedPath(start) ?? committedPath(row);
    if (!path) return {};
    let song = null;
    let selection = null;
    let ownRow = true;
    for (let i = path.length - 1, steps = 0; i >= 0 && !selection; i--, steps++) {
      const f = path[i];
      const el = f.stateNode instanceof Element ? f.stateNode : null;
      // from the list itself upwards, nothing is about this one row any more
      if (ownRow && el && !row.contains(el) && (el.matches(LIST) || el.querySelectorAll(ROW).length > 1)) ownRow = false;
      const p = f.memoizedProps;
      if (ownRow && !song && steps < 16) song = songFromProps(p);
      // every list hands its selection down from a provider above it
      if (typeof p?.value?.getSelected === "function") selection = p.value;
    }
    if (!song) {
      const rowFiber = path.find((f) => f.stateNode === row) ?? path[path.length - 1];
      const uri = searchElements(rowFiber.memoizedProps);
      if (uri) song = { uri, uid: null, index: null };
    }
    return { song, selection };
  };

  // The songs in a list's selection, in list order. Unlike the rows on screen, this
  // includes selected songs that have scrolled out of view.
  const fromSelection = (selection) =>
    (attempt(() => selection.getSelected()) ?? [])
      .filter((s) => ok(s?.uri))
      .map((s) => ({ uri: s.uri, uid: text(s.uid), index: whole(s.index) }));

  const songOfRow = (row) => {
    const link = uriFromLink(row);
    return link ? { uri: link, uid: null, index: null } : (attempt(() => reactInfo(row))?.song ?? null);
  };

  // -- Which songs the key applies to --
  const hoveredRow = () => [...document.querySelectorAll(`:is(${ROW}):hover`)].pop() ?? null;
  const selectedRows = () => {
    const scope = document.querySelector("#main-view") ?? document;
    const rows = [...scope.querySelectorAll(SELECTED)].map((el) => el.closest(ROW)).filter(Boolean);
    return [...new Set(rows)];
  };
  const UNKNOWN = "Couldn't work out which song that is";

  function chosenSongs() {
    const hovered = hoveredRow();
    if (hovered) {
      const r = attempt(() => reactInfo(hovered)) ?? {};
      const link = uriFromLink(hovered);
      // what the link says wins; React's copy adds the uid when the two agree
      const song = link ? (r.song?.uri === link ? r.song : { uri: link, uid: null, index: null }) : (r.song ?? null);
      const picked = r.selection ? fromSelection(r.selection) : [];
      const selected =
        hovered.matches(SELECTED) ||
        !!hovered.querySelector(SELECTED) ||
        (!!song && picked.some((s) => (song.uid && s.uid === song.uid) || (song.index !== null && s.index === song.index && s.uri === song.uri)));

      let songs = song ? [song] : []; // hovering an unselected song → just that one
      if (selected) {
        const all = picked.length ? picked : selectedRows().map(songOfRow).filter(Boolean);
        if (all.length) songs = all; // hovering one of a selection → the lot
      }
      return { songs, inQueue: hovered.matches(QUEUE_ROW), problem: UNKNOWN };
    }

    // Not over a song → whatever is selected. Ask each list on screen, through one of its rows.
    const lists = new Map();
    for (const row of document.querySelectorAll(ROW)) lists.set(row.closest(LIST) ?? row.parentElement, row);
    const asked = new Set();
    for (const row of lists.values()) {
      const selection = attempt(() => reactInfo(row))?.selection;
      if (!selection || asked.has(selection)) continue;
      asked.add(selection);
      const songs = fromSelection(selection);
      if (songs.length) return { songs, inQueue: row.matches(QUEUE_ROW) };
    }
    const rows = selectedRows();
    return {
      songs: rows.map(songOfRow).filter(Boolean),
      inQueue: false,
      problem: rows.length ? UNKNOWN : "Nothing to do — hover over a song or select some first",
    };
  }

  // -- The queue --
  const player = () => window.Spicetify?.Platform?.PlayerAPI;
  const ref = ({ uri, uid }) => ({ uri, uid });
  const count = (n) => (n > 1 ? `${n} songs ` : "");

  // What plays after the current song, in order: the songs queued by hand, then the rest of
  // the playlist or album. Each entry is { uri, uid, byHand }.
  const upcoming = (p) => {
    const q = attempt(() => p.getQueue()) ?? {};
    const entry = (byHand) => (t) => ({ uri: t?.uri ?? t?.contextTrack?.uri, uid: text(t?.uid ?? t?.contextTrack?.uid), byHand });
    return [...(q.queued ?? []).map(entry(true)), ...(q.nextUp ?? []).map(entry(false))].filter((t) => t.uri);
  };

  // Each returns true if it changed the queue.
  const DO = {
    async add(p, { songs }) {
      const uris = [...new Set(songs.map((s) => s.uri))];
      await p.addToQueue(uris.map((uri) => ({ uri }))); // shows Spotify's own "Added to queue"
      return true;
    },

    async next(p, { songs, inQueue }) {
      const list = upcoming(p);
      // Songs picked in the queue panel are already in the queue: move them up rather than
      // add second copies.
      const entries = inQueue ? songs.map((s) => s.uid && list.find((t) => t.uid === s.uid)) : [];
      if (entries.length && entries.every(Boolean) && p.reorderQueue) {
        const moving = [...new Set(entries)];
        const anchor = list.find((t) => !moving.includes(t)); // the first song that stays put
        if (!anchor || moving.every((t, i) => t === list[i])) {
          notify(moving.length > 1 ? "Those are already next in the queue" : "That's already next in the queue");
          return false;
        }
        await p.reorderQueue(moving.map(ref), { before: ref(anchor) });
        notify(`Playing ${count(moving.length)}next`);
        return true;
      }

      const uris = [...new Set(songs.map((s) => s.uri))];
      const fresh = uris.map((uri) => ({ uri }));
      const first = list.find((t) => t.byHand);
      if (!first) {
        // nothing queued by hand yet, so the end of the queue is also the front
        await p.addToQueue(fresh); // shows Spotify's own "Added to queue"
        return true;
      }
      if (!p.insertIntoQueue) {
        notify("This version of Spotify can't put songs at the front of the queue", true);
        return false;
      }
      await p.insertIntoQueue(fresh, { before: ref(first) });
      notify(`Playing ${count(uris.length)}next`);
      return true;
    },

    async remove(p, { songs, inQueue }) {
      if (!p.removeFromQueue) {
        notify("This version of Spotify can't remove songs from the queue", true);
        return false;
      }
      const list = upcoming(p);
      const out = new Set();
      for (const s of songs) {
        // A row in the queue panel is one particular entry. A song picked anywhere else
        // means every copy of it that was queued by hand — not the playlist's own upcoming songs.
        const exact = inQueue && s.uid ? list.filter((t) => t.uid === s.uid) : [];
        for (const t of exact.length ? exact : list.filter((t) => t.byHand && t.uri === s.uri)) out.add(t);
      }
      if (!out.size) {
        notify(songs.length > 1 ? "None of those songs are in the queue" : "That song isn't in the queue", true);
        return false;
      }
      await p.removeFromQueue([...out].map(ref));
      notify(`Removed ${count(out.size)}from queue`);
      return true;
    },
  };

  // One at a time. Play-next and remove hand Spotify the whole queue back, so each must
  // start from a copy that already has the previous change in it.
  let busy = Promise.resolve();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function run(action) {
    const picked = chosenSongs(); // decided now, while the mouse is still where it was
    if (!picked.songs.length) return notify(picked.problem, true);
    busy = busy.then(async () => {
      const p = player();
      if (!p?.addToQueue) return notify("Spotify isn't ready yet — try again in a moment", true);
      const before = attempt(() => p.getQueue());
      try {
        const changed = await DO[action.id](p, picked);
        // Spotify swaps in a new copy of the queue a moment after each change; wait for it
        for (let i = 0; changed && before && i < 20 && attempt(() => p.getQueue()) === before; i++) await sleep(25);
      } catch (err) {
        console.error("[spotify-queue-manager]", err);
        notify(`Couldn't ${action.failed}: ${err?.message ?? err}`, true);
      }
    });
  }

  // -- The keybinds --
  const keys = Object.fromEntries(ACTIONS.map((a) => [a.id, a.key]));
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    for (const a of ACTIONS) if (text(saved?.[a.id])) keys[a.id] = saved[a.id];
  } catch {}

  // Turn a key event into a "ctrl+shift+q" style string (by physical key, so it doesn't
  // depend on keyboard layout or on Shift changing the character).
  const KEY_NAMES = {
    Space: "space", Enter: "enter", Backspace: "backspace", Delete: "del", Insert: "ins",
    Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    Minus: "-", Equal: "=", Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'",
    BracketLeft: "[", BracketRight: "]", Backslash: "\\", Backquote: "`",
  };
  const comboFromEvent = (e) => {
    const c = e.code || "";
    const key =
      KEY_NAMES[c] ??
      (/^Key[A-Z]$/.test(c) ? c[3].toLowerCase()
        : /^(Digit|Numpad)\d$/.test(c) ? c.slice(-1)
        : /^F\d{1,2}$/.test(c) ? c.toLowerCase()
        : null);
    if (!key) return null; // a modifier on its own, or a key that can't be bound
    const mods = [e.ctrlKey && "ctrl", e.altKey && "alt", e.shiftKey && "shift", e.metaKey && "meta"].filter(Boolean);
    return [...mods, key].join("+");
  };

  // A plain key must not fire while you're typing; a Ctrl/Alt combo or an F-key is fine anywhere.
  const TEXT_INPUTS = /^(text|search|email|url|tel|password|number|)$/i;
  const isTextField = (el) =>
    !!el && (el.isContentEditable || el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && TEXT_INPUTS.test(el.getAttribute("type") ?? "")));
  const typesText = (combo) => !/(^|\+)(ctrl|alt|meta)\+/.test(combo) && !/(^|\+)f\d{1,2}$/.test(combo);

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing) return;
      const combo = comboFromEvent(e);
      const action = combo && ACTIONS.find((a) => keys[a.id] === combo);
      if (!action) return;
      if (e.target?.closest?.("[data-spotify-queue-manager-settings]")) return; // the boxes that record a new key
      if (isTextField(e.target) && typesText(combo)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) run(action); // holding the key down acts once, not dozens of times
    },
    true
  );

  // -- Profile menu → dialog to change the keys --
  const openSettings = () => {
    const S = window.Spicetify;
    const box = document.createElement("div");
    box.setAttribute("data-spotify-queue-manager-settings", "");
    const field = "width:170px;box-sizing:border-box;padding:10px;font-size:16px;text-align:center;border-radius:4px;border:1px solid #777;background:transparent;color:inherit";
    box.innerHTML = `
      <p style="margin:0 0 12px">Click a box, then press the key or combination you want.</p>
      ${ACTIONS.map((a) => `
      <label style="display:flex;align-items:center;gap:12px;margin:0 0 8px">
        <span style="margin-right:auto">${a.label}</span>
        <input readonly data-action="${a.id}" style="${field}">
      </label>`).join("")}
      <p data-problem style="margin:12px 0 0;min-height:18px;font-size:13px;color:#f3727f"></p>
      <div style="display:flex;gap:8px;align-items:center;margin-top:8px">
        <span style="margin-right:auto;opacity:.6;font-size:12px">v${VERSION}</span>
        <button data-reset style="padding:8px 16px;border-radius:20px;border:1px solid #777;background:transparent;color:inherit;cursor:pointer">Reset to Q, W, E</button>
        <button data-save style="padding:8px 16px;border-radius:20px;border:0;background:#1ed760;color:#000;font-weight:700;cursor:pointer">Save</button>
      </div>`;
    const inputs = [...box.querySelectorAll("input")];
    const problem = box.querySelector("[data-problem]");
    const pending = { ...keys };
    const show = () => inputs.forEach((input) => (input.value = pending[input.dataset.action]));
    show();
    for (const input of inputs) {
      input.addEventListener("keydown", (e) => {
        if (e.code === "Escape" || e.code === "Tab") return; // leave these to the dialog
        e.preventDefault();
        e.stopPropagation();
        const combo = comboFromEvent(e);
        if (!combo) return;
        pending[input.dataset.action] = combo;
        problem.textContent = "";
        show();
      });
    }
    box.querySelector("[data-reset]").onclick = () => {
      for (const a of ACTIONS) pending[a.id] = a.key;
      problem.textContent = "";
      show();
    };
    box.querySelector("[data-save]").onclick = () => {
      const clash = ACTIONS.find((a) => ACTIONS.some((b) => b !== a && pending[b.id] === pending[a.id]));
      if (clash) return (problem.textContent = `"${pending[clash.id]}" is set for more than one shortcut. Each needs its own key.`);
      Object.assign(keys, pending);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(keys));
      } catch {}
      S.PopupModal.hide();
      notify(`Spotify Queue Manager keybinds set to ${ACTIONS.map((a) => keys[a.id]).join(", ")}`);
    };
    S.PopupModal.display({ title: MENU_LABEL, content: box });
    setTimeout(() => inputs[0].focus(), 50);
  };

  // The shortcuts above don't wait for this: if the menu isn't available yet (or ever),
  // the keys still work.
  (function addMenuItem(tries = 0) {
    const Menu = window.Spicetify?.Menu;
    if (Menu?.Item) {
      try {
        new Menu.Item(MENU_LABEL, false, openSettings).register();
      } catch (err) {
        console.warn("[spotify-queue-manager] couldn't add the menu item", err);
      }
    } else if (tries < 200) setTimeout(() => addMenuItem(tries + 1), 300);
  })();
})();
