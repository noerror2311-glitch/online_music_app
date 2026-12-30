const $ = s => document.querySelector(s);
const media = $('#media');

// ---------- Saved data (kept in this browser) ----------
let data = { liked: [], playlists: [] };
try { data = JSON.parse(localStorage.getItem('player-data')) || data; } catch (e) {}
data = { history: [], plays: {}, follows: [], faces: {}, source: {}, ...data };
let save = () => {
  try { localStorage.setItem('player-data', JSON.stringify(data)); }
  catch (e) { alert('Could not save. Browser storage may be full or blocked.'); }
};

let tab = 'music', queue = [], index = 0, errors = 0;
const views = { music: null, video: null };   // remembers each tab's results

// ---------- Random mixes ----------
const THEMES = ['Chill','Jazz','Lofi','Classical','Rock','Hip Hop','Electronic','Folk','Blues',
  'Acoustic','Piano','Indian Classical','Sitar','Ambient','Dance','Reggae','Instrumental','Pop'];

// ---------- Internet Archive ----------
async function getJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(res.status);
  return res.json();
}

const fileUrl = (id, name) =>
  'https://archive.org/download/' + id + '/' + name.split('/').map(encodeURIComponent).join('/');

// "245.3" or "4:05" -> seconds
const seconds = v => String(v || '').split(':').reduce((sum, n) => sum * 60 + Number(n), 0) || 0;

async function findTracks(term, type, random, opts = {}) {
  const clean = term.replace(/[^\p{L}\p{M}\p{N} ]/gu, ' ').trim().toLowerCase();
  if (!clean) return [];
  const words = '(' + clean.split(/\s+/).join(' AND ') + ')';
  let q = opts.by
    ? `creator:${words}` + (opts.remix ? ' AND title:remix' : '')
    : `(title:${words} OR creator:${words} OR subject:${words})`;
  q += ' AND NOT access-restricted-item:true';
  q += type === 'music'
    ? ' AND mediatype:audio AND format:(MP3)'
    : ' AND mediatype:movies AND format:(MPEG4 OR "h.264") AND (subject:(music OR song) OR title:(music OR song))';
  const page = random ? 1 + Math.floor(Math.random() * 3) : 1;
  const params = new URLSearchParams({ q, rows: opts.rows || 10, page, output: 'json' });
  params.append('fl[]', 'identifier');
  params.append('sort[]', opts.sort || 'downloads desc');
  const found = await getJSON('https://archive.org/advancedsearch.php?' + params);

  const items = await Promise.allSettled(
    found.response.docs.map(d => getJSON('https://archive.org/metadata/' + d.identifier)));

  const ext = type === 'music' ? /\.mp3$/i : /\.mp4$/i;
  const tracks = [];
  for (const r of items) {
    if (r.status !== 'fulfilled' || !r.value.files) continue;
    const meta = r.value.metadata, id = meta.identifier;
    // Files that are copies of the same recording become quality choices of one track
    const groups = new Map();
    for (const f of r.value.files) {
      if (!ext.test(f.name) || f.private === 'true') continue;
      const base = f.name.replace(/(_\d+kb|\.ia|_vbr)?\.\w+$/i, '');
      groups.set(base, [...(groups.get(base) || []), f]);
    }
    let list = [...groups.values()].map(g => g.sort((x, y) => (y.height - x.height || y.size - x.size) || 0));
    const name = g => g[0].title || g[0].name;
    const matching = list.filter(g => name(g).toLowerCase().includes(clean));
    if (matching.length) list = matching;
    for (const g of list.slice(0, 4)) {
      const f = g[0];
      tracks.push({
        type,
        url: fileUrl(id, f.name),
        sources: type === 'video' ? g.map((v, n) => ({
          url: fileUrl(id, v.name),
          label: (+v.height ? v.height + 'p' : 'Version ' + (n + 1)) +
            (+v.size ? ' · ' + Math.round(v.size / 1048576) + ' MB' : '')
        })) : undefined,
        length: seconds(g.map(v => v.length).find(Boolean)),
        title: f.title || f.name.split('/').pop().replace(ext, '').replace(/_/g, ' '),
        artist: String(f.artist || f.creator || meta.creator || 'Unknown artist'),
        img: 'https://archive.org/services/img/' + id
      });
    }
  }
  if (random) tracks.sort(() => Math.random() - 0.5);
  return tracks;
}

const fmt = s => {
  s = Math.floor(s) || 0;
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, '0');
  return h ? h + ':' + String(m).padStart(2, '0') + ':' + sec : m + ':' + sec;
};

// ---------- YouTube (official Data API and embedded player only) ----------
const sourceOf = type => data.source[type] || (type === 'video' ? 'youtube' : 'archive');
const ytCache = new Map();   // saves the daily search allowance
const decode = text => new DOMParser().parseFromString(text, 'text/html').documentElement.textContent;

async function findYouTube(term, type) {
  const id = type + '|' + term.toLowerCase();
  if (ytCache.has(id)) return ytCache.get(id);
  const res = await fetch('/api/youtube?' + new URLSearchParams({ q: term }));
  const reply = await res.json().catch(() => ({}));
  if (!res.ok || !reply.search) throw new Error(reply.error || 'YouTube search only works on the deployed Netlify site.');
  const lengths = new Map(reply.videos.map(v => {
    const m = v.contentDetails.duration.match(/(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/) || [];
    return [v.id, (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)];
  }));
  const tracks = reply.search.map(x => ({
    type, yt: x.id.videoId, url: 'https://www.youtube.com/watch?v=' + x.id.videoId,
    title: decode(x.snippet.title), artist: decode(x.snippet.channelTitle).replace(/ - Topic$/, ''),
    img: x.snippet.thumbnails.medium.url, length: lengths.get(x.id.videoId) || 0
  }));
  ytCache.set(id, tracks);
  return tracks;
}

const search = (term, type, random) =>
  sourceOf(type) === 'youtube' ? findYouTube(term + ' songs', type) : findTracks(term, type, random);

let yt = null, ytReady = null;
const isYT = () => !!queue[index]?.yt;

function makeYT() {
  return ytReady ||= new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => {
      const player = new YT.Player('ytplayer', {
        playerVars: { playsinline: 1, rel: 0 },
        events: {
          onReady: () => resolve(yt = player),
          onStateChange: e => {
            if (!isYT()) return;
            if (e.data === 1) { errors = 0; remember(); }
            $('#play').textContent = e.data === 1 ? '⏸' : '▶';
            if (e.data === 0) media.loop ? player.playVideo() : playAt(index + 1);
          },
          onError: () => { if (isYT()) skipBroken(); }
        }
      });
    };
    const script = el('script', { src: 'https://www.youtube.com/iframe_api' });
    script.onerror = () => { ytReady = null; reject(new Error('YouTube could not load')); };
    document.head.append(script);
  });
}

// One set of controls for both players
const position = () => isYT() ? yt?.getCurrentTime?.() || 0 : media.currentTime;
const duration = () => isYT() ? yt?.getDuration?.() || 0 : (isFinite(media.duration) ? media.duration : 0);
const seekTo = s => isYT() ? yt?.seekTo(s, true) : media.duration && (media.currentTime = s);
const skipBroken = () => {
  if (++errors < Math.min(queue.length, 5)) playAt(index + 1);
  else $('#now').textContent = 'These could not be played. Try another.';
};
// YouTube must stay visible while playing, so pause it when this browser tab is hidden
document.addEventListener('visibilitychange', () => { if (document.hidden && isYT()) yt?.pauseVideo(); });
setInterval(() => { if (isYT()) showTime(); }, 500);

// ---------- Artists ----------
async function findArtists(term) {
  const clean = term.replace(/[^\p{L}\p{M}\p{N} ]/gu, ' ').trim().toLowerCase();
  if (!clean) return [];
  const words = clean.split(/\s+/);
  const params = new URLSearchParams({ rows: 50, output: 'json',
    q: `creator:(${words.join(' AND ')}) AND mediatype:audio AND format:(MP3) AND NOT access-restricted-item:true` });
  params.append('fl[]', 'identifier');
  params.append('fl[]', 'creator');
  params.append('sort[]', 'downloads desc');
  const found = await getJSON('https://archive.org/advancedsearch.php?' + params);
  const artists = new Map();
  for (const d of found.response.docs)
    for (const name of [].concat(d.creator || []))
      if (words.every(w => name.toLowerCase().includes(w)) && !artists.has(name.toLowerCase()))
        artists.set(name.toLowerCase(), { name, img: 'https://archive.org/services/img/' + d.identifier });
  return [...artists.values()].slice(0, 6);
}

function artistCard(name, img) {
  const on = data.follows.includes(name);
  const open = el('button', { className: 'face', onclick: () => openProfile(name, img) },
    data.faces[name] || img ? el('img', { className: 'cover', src: data.faces[name] || img, alt: '' })
      : el('div', { className: 'cover', textContent: '🎤' }),
    el('b', { textContent: name }));
  return el('div', { className: 'card artist' }, open,
    el('button', { textContent: on ? '✓ Following' : '＋ Follow', className: on ? 'on' : '',
      onclick: () => toggleFollow(name, img) }));
}

let profile = null;
async function openProfile(name, img) {
  const mine = profile = { name, img, tracks: [], message: 'Loading…' };
  tab = 'library'; editing = null; render(); scrollTo(0, 0);
  try {
    mine.tracks = await findTracks(name, 'music', false, { by: true, sort: 'publicdate desc' });
    mine.message = mine.tracks.length ? '' : 'No songs found for this artist.';
  } catch (e) { mine.message = 'Could not load songs. Open the profile again to retry.'; }
  if (profile === mine && tab === 'library') render();
}

function renderProfile() {
  const { name, img, tracks, message } = profile;
  const face = data.faces[name] || img || tracks[0]?.img;
  const on = data.follows.includes(name);
  $('#library').replaceChildren(
    el('button', { textContent: '← Library', onclick: () => { profile = null; render(); } }),
    el('div', { className: 'head' },
      face ? el('img', { className: 'cover round', src: face, alt: '' }) : el('div', { className: 'cover round', textContent: '🎤' }),
      el('div', { style: 'flex:1;min-width:0' }, el('h2', { textContent: name }),
        el('div', { className: 'tools' },
          el('button', { className: 'go', textContent: '▶ Play all', disabled: !tracks.length, onclick: () => start(tracks, 0) }),
          el('button', { textContent: on ? '✓ Following' : '＋ Follow', onclick: () => toggleFollow(name, face) })))),
    el('h2', { textContent: 'Songs, newest uploads first' }),
    ...(message ? [el('p', { className: 'msg', textContent: message })] : trackList(tracks)));
}

// ---------- Screen building ----------
function el(tag, props = {}, ...kids) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
}
const isLiked = t => data.liked.some(x => x.url === t.url);

function trackList(tracks, playlist) {
  return tracks.map((t, i) => {
    const like = el('button', { textContent: isLiked(t) ? '♥' : '♡', title: 'Like',
      className: isLiked(t) ? 'on' : '', onclick: () => toggleLike(t) });
    const extra = playlist
      ? el('button', { textContent: '✕', title: 'Remove from playlist', onclick: () => {
          playlist.tracks.splice(i, 1); save(); renderLibrary(); } })
      : el('button', { textContent: '＋', title: 'Add to playlist', onclick: () => openPicker(t) });
    return el('div', { className: 'row' },
      el('img', { src: t.img, alt: '', loading: 'lazy' }),
      el('button', { className: 'info', onclick: () => start(tracks, i) },
        el('b', { textContent: t.title }), el('small', { textContent: t.artist })),
      el('small', { textContent: t.length ? fmt(t.length) : '' }), like, extra);
  });
}

function render() {
  document.querySelectorAll('nav button').forEach(b =>
    b.classList.toggle('active', b.dataset.tab === tab));
  $('#heading').textContent = { music: 'Music', video: 'Video', library: 'Your Library' }[tab];
  $('#browse').hidden = tab === 'library';
  $('#library').hidden = tab !== 'library';
  if (tab === 'library') return renderLibrary();

  $('#query').placeholder = tab === 'music' ? 'Search songs or artists' : 'Search music videos';
  $('#sourcePick').value = sourceOf(tab);
  const box = $('#content'), view = views[tab];
  if (!view) {   // default screen
    box.replaceChildren(
      ...(tab === 'music' ? homeSections() : []),
      el('h2', { textContent: tab === 'music' ? '✨ Mixes' : '✨ Video mixes' }),
      el('div', { className: 'grid' }, ...THEMES.map((name, i) => {
        const card = el('button', { className: 'mix', textContent: name + ' Mix',
          onclick: () => load(name, name + ' Mix', true) });
        card.style.background = `linear-gradient(135deg,hsl(${i * 20},60%,42%),hsl(${i * 20 + 50},60%,22%))`;
        return card;
      })));
    return;
  }
  box.replaceChildren(
    el('h2', {}, el('span', { textContent: view.title }),
      el('button', { textContent: '← Mixes', onclick: () => { views[tab] = null; $('#query').value = ''; render(); } })),
    ...(view.artists?.length ? [el('h2', { textContent: '🎤 Artists' }),
      el('div', { className: 'grid' }, ...view.artists.map(a => artistCard(a.name, a.img))),
      el('h2', { textContent: '🎵 Songs' })] : []),
    ...(view.message ? [el('p', { className: 'msg', textContent: view.message })] : trackList(view.tracks)));
}

async function load(term, title, random = false) {
  const type = tab;
  const view = views[type] = { title, tracks: [], message: 'Loading…' };
  render();
  if (type === 'music' && !random && sourceOf(type) === 'archive') findArtists(term).then(artists => {
    view.artists = artists;
    if (views[type] === view && tab === type) render();
  }).catch(() => {});
  try {
    view.tracks = await search(term, type, random);
    view.message = view.tracks.length ? '' : 'No songs found. Try another word.';
  } catch (e) {
    view.message = sourceOf(type) === 'youtube' ? e.message : 'Could not reach the Internet Archive. Check your connection and try again.';
  }
  if (views[type] === view && tab === type) render();   // ignore outdated results
}

// ---------- Music home screen ----------
let feed = null;
const known = a => a && a !== 'Unknown artist';

function favArtists() {   // followed, liked and often played artists score highest
  const score = { ...data.plays };
  data.liked.filter(t => t.type === 'music' && !t.yt).forEach(t => score[t.artist] = (score[t.artist] || 0) + 3);
  data.follows.forEach(a => score[a] = (score[a] || 0) + 5);
  return Object.keys(score).filter(known).sort((a, b) => score[b] - score[a]).slice(0, 2);
}

function loadFeed() {
  const favs = favArtists(), follows = data.follows.slice(-3);
  const key = JSON.stringify([favs, follows]);
  if (feed?.key === key) return;
  const mine = feed = { key };
  const section = async (name, searches, limit = 8) => {
    const results = await Promise.allSettled(searches);
    const seen = new Set();
    mine[name] = {
      failed: results.length > 0 && results.every(r => r.status === 'rejected'),
      tracks: results.flatMap(r => r.status === 'fulfilled' ? r.value.slice(0, Math.ceil(limit / results.length)) : [])
        .filter(t => !seen.has(t.url) && seen.add(t.url))
    };
    if (feed === mine && tab === 'music' && !views.music) render();
  };
  const theme = THEMES[Math.floor(Math.random() * THEMES.length)];
  const heard = new Set(data.history.map(t => t.url));
  section('recommended', [...favs.map(a => findTracks(a, 'music', false, { by: true, rows: 5 })),
      findTracks(theme, 'music', true, { rows: 5 })]
    .map(search => search.then(list => list.filter(t => !heard.has(t.url)))), 9);
  section('latest', follows.map(a => findTracks(a, 'music', false, { by: true, rows: 3, sort: 'publicdate desc' })), 6);
  section('remix', favs.map(a => findTracks(a, 'music', false, { by: true, remix: true, rows: 4 })), 8);
}

function homeSections() {
  loadFeed();
  const note = text => el('p', { className: 'msg', textContent: text });
  const block = (title, name, empty) => {
    const part = feed[name];
    return [el('h2', { textContent: title }),
      ...(!part ? [note('Loading…')]
        : part.failed ? [note('Could not load. Tap Music to try again.')]
        : part.tracks.length ? trackList(part.tracks) : [note(empty)])];
  };
  return [
    ...block('⭐ Recommended songs', 'recommended', 'Nothing to recommend yet.'),
    ...(data.history.length >= 10
      ? [el('h2', { textContent: '🔁 Listen again' }), ...trackList(data.history.slice(0, 10))] : []),
    ...block('🆕 Latest from artists you follow', 'latest',
      data.follows.length ? 'No songs found for these artists.' : 'Search for an artist above and tap Follow to see their songs here.'),
    el('div', { className: 'tools' }, ...data.follows.map(a =>
      el('button', { textContent: '✓ ' + a, title: 'Unfollow', onclick: () => toggleFollow(a) }))),
    ...block('🎛 Your favourite artist remixes', 'remix',
      favArtists().length ? 'No remixes found for your favourite artists.' : 'Play or like a few songs first.')
  ];
}

function showFollow() {
  const artist = queue[index]?.artist, on = data.follows.includes(artist);
  $('#follow').hidden = isYT() || !known(artist);
  $('#follow').textContent = on ? '✓ Following' : '＋ Follow artist';
  $('#follow').classList.toggle('on', on);
}
function toggleFollow(artist, img = queue[index]?.artist === artist ? queue[index].img : '') {
  if (img) data.faces[artist] = img;
  data.follows = data.follows.includes(artist) ? data.follows.filter(a => a !== artist) : [...data.follows, artist];
  save(); showFollow(); render();
}

// Remember what was actually played (songs only), newest first
let counted = '';
function remember() {
  const t = queue[index];
  if (!t || t.type !== 'music' || counted === t.url) return;
  counted = t.url;
  data.history = [t, ...data.history.filter(x => x.url !== t.url)].slice(0, 50);
  if (!t.yt && known(t.artist)) data.plays[t.artist] = (data.plays[t.artist] || 0) + 1;
  save();
}

// ---------- Library ----------
let libTerm = '', editing = null, finder = null;

function cover(p) {
  const src = p.image || p.tracks[0]?.img;
  return src ? el('img', { className: 'cover', src, alt: '' }) : el('div', { className: 'cover', textContent: '🎶' });
}

function renderLibrary() {
  if (profile) return renderProfile();
  if (editing) return renderPlaylist(editing);
  const results = el('div');
  const search = el('input', { type: 'search', value: libTerm, placeholder: 'Search your songs, playlists and artists',
    oninput: () => { libTerm = search.value; showLibrary(results); } });
  $('#library').replaceChildren(
    el('form', { onsubmit: e => e.preventDefault() }, search,
      el('button', { type: 'button', className: 'go', textContent: '＋ Create', onclick: openCreate })),
    results);
  showLibrary(results);
}

function showLibrary(box) {
  const term = libTerm.trim().toLowerCase();
  const has = text => text.toLowerCase().includes(term);
  const match = t => has(t.title + ' ' + t.artist);
  const liked = data.liked.filter(match);
  const lists = data.playlists.filter(p => has(p.name) || p.tracks.some(match));
  const artists = data.follows.filter(has);
  box.replaceChildren(
    el('h2', { textContent: `Following (${artists.length})` }),
    artists.length ? el('div', { className: 'grid' }, ...artists.map(a => artistCard(a)))
      : el('p', { className: 'msg', textContent: term ? 'No matching artists.' : 'Search an artist in Music and tap Follow.' }),
    el('h2', { textContent: 'Playlists' }),
    lists.length ? el('div', { className: 'grid' }, ...lists.map(p =>
        el('button', { className: 'card', onclick: () => { editing = p; finder = null; render(); } },
          cover(p), el('b', { textContent: p.name }), el('small', { textContent: p.tracks.length + ' items' }))))
      : el('p', { className: 'msg', textContent: term ? 'No matching playlists.' : 'Tap Create to make your first playlist.' }),
    el('h2', { textContent: `♥ Liked (${liked.length})` }),
    ...(liked.length ? trackList(liked)
      : [el('p', { className: 'msg', textContent: term ? 'No matching liked songs.' : 'Tap ♡ on a song to save it here.' })]));
}

function openCreate() {
  const d = $('#picker');
  d.replaceChildren(el('b', { textContent: 'Create' }),
    el('button', { textContent: '🎶 Playlist', onclick: () => {
      editing = { name: 'My playlist ' + (data.playlists.length + 1), image: '', tracks: [] };
      data.playlists.push(editing); finder = null; save(); d.close(); render();
    } }),
    el('button', { textContent: 'Cancel', onclick: () => d.close() }));
  d.showModal();
}

// Shrink the chosen picture so it fits in browser storage
async function setPicture(p, file) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type) || file.size > 5_000_000)
    return alert('Choose a JPG, PNG, WebP or GIF picture under 5 MB.');
  try {
    const bitmap = await createImageBitmap(file);
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = el('canvas', { width: 300, height: 300 });
    canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2,
      side, side, 0, 0, 300, 300);
    p.image = canvas.toDataURL('image/jpeg', 0.8);
    save(); render();
  } catch (e) { alert('That picture could not be opened. Try a JPG or PNG.'); }
}

function renderPlaylist(p) {
  const file = el('input', { type: 'file', accept: 'image/*', hidden: true,
    onchange: () => file.files[0] && setPicture(p, file.files[0]) });
  const picture = cover(p);
  picture.title = 'Change picture';
  picture.onclick = () => file.click();
  const name = el('input', { type: 'text', value: p.name, maxLength: 40, ariaLabel: 'Playlist name',
    oninput: () => { p.name = name.value.trim() || 'Untitled playlist'; save(); } });

  const query = el('input', { type: 'search', value: finder?.term || '', placeholder: 'Find songs or videos to add' });
  const find = async type => {
    const term = query.value.trim();
    if (!term) return query.focus();
    const mine = finder = { term, tracks: [], message: 'Loading…' };
    render();
    try {
      mine.tracks = await search(term, type, false);
      mine.message = mine.tracks.length ? '' : 'Nothing found. Try another word.';
    } catch (e) { mine.message = 'Search failed. ' + e.message; }
    if (finder === mine && editing === p && tab === 'library') render();
  };

  const found = !finder ? [] : finder.message
    ? [el('p', { className: 'msg', textContent: finder.message })]
    : finder.tracks.map((t, i) => {
        const added = p.tracks.some(x => x.url === t.url);
        return el('div', { className: 'row' },
          el('img', { src: t.img, alt: '' }),
          el('button', { className: 'info', onclick: () => start(finder.tracks, i) },
            el('b', { textContent: t.title }), el('small', { textContent: t.artist })),
          el('button', { textContent: added ? '✓ Added' : '＋ Add', disabled: added,
            onclick: () => { p.tracks.push(t); save(); render(); } }));
      });

  $('#library').replaceChildren(
    el('button', { textContent: '← Library', onclick: () => { editing = null; render(); } }),
    el('div', { className: 'head' }, picture,
      el('div', { style: 'flex:1;min-width:0' }, name,
        el('div', { className: 'tools' },
          el('button', { className: 'go', textContent: '▶ Play all', disabled: !p.tracks.length, onclick: () => start(p.tracks, 0) }),
          el('button', { textContent: '🖼 Picture', onclick: () => file.click() }),
          el('button', { textContent: '🗑 Delete', onclick: () => {
            if (!confirm(`Delete "${p.name}"?`)) return;
            data.playlists.splice(data.playlists.indexOf(p), 1); editing = null; save(); render(); } })))),
    file,
    el('h2', { textContent: `In this playlist (${p.tracks.length})` }),
    ...(p.tracks.length ? trackList(p.tracks, p) : [el('p', { className: 'msg', textContent: 'Empty. Add songs or videos below.' })]),
    el('h2', { textContent: 'Add songs and videos' }),
    el('form', { onsubmit: e => { e.preventDefault(); find('music'); } }, query),
    el('div', { className: 'tools' },
      el('button', { textContent: '🎵 Search songs', onclick: () => find('music') }),
      el('button', { textContent: '🎬 Search videos', onclick: () => find('video') })),
    ...found);
}

function toggleLike(t) {
  data.liked = isLiked(t) ? data.liked.filter(x => x.url !== t.url) : [...data.liked, t];
  save(); render();
}

function openPicker(t) {
  const d = $('#picker');
  const add = p => {
    if (!p.tracks.some(x => x.url === t.url)) p.tracks.push(t);
    save(); d.close();
  };
  d.replaceChildren(el('b', { textContent: 'Add to playlist' }),
    ...data.playlists.map(p => el('button', { textContent: p.name, onclick: () => add(p) })),
    el('button', { textContent: '＋ New playlist', onclick: () => {
      const name = (prompt('Playlist name') || '').trim();
      if (!name) return;
      const p = { name, tracks: [] };
      data.playlists.push(p); add(p);
    } }),
    el('button', { textContent: 'Cancel', onclick: () => d.close() }));
  d.showModal();
}

// ---------- Player ----------
function start(list, i) { queue = [...list]; errors = 0; playAt(i); }

function playAt(i) {
  index = (i + queue.length) % queue.length;
  const t = queue[index];
  $('#player').hidden = false;
  media.hidden = !!t.yt || t.type !== 'video';
  $('#art').hidden = !!t.yt || t.type === 'video';
  $('#ytbox').hidden = !t.yt;
  $('#art').replaceChildren(el('img', { className: 'cover', src: t.img, alt: '' }));
  $('#now').textContent = t.title + ' · ' + t.artist;
  if (t.yt) {
    media.pause(); media.removeAttribute('src'); media.load();
    makeYT().then(player => {
      if (queue[index] !== t) return;
      player.loadVideoById(t.yt);
      player.setPlaybackRate(+$('#speed').value);
      player.setVolume($('#volume').value * 100);
    }).catch(e => $('#now').textContent = e.message);
  } else {
    yt?.stopVideo();
    media.src = t.url;
    media.playbackRate = media.defaultPlaybackRate = +$('#speed').value;
    media.play().catch(() => {});
  }
  $('#videoTools').hidden = !!t.yt || t.type !== 'video';
  $('#quality').replaceChildren(...(t.sources || [{ url: t.url, label: 'Original' }])
    .map(v => el('option', { value: v.url, textContent: v.label })));
  $('#bgart').style.backgroundImage = 'url("' + encodeURI(t.img || '') + '")';
  showTime();
  showFollow();
  counted = '';
  if (!$('#lyrics').hidden) loadLyrics();
}

function showTime() {
  const total = duration() || queue[index]?.length || 0;
  $('#seek').value = total ? position() / total * 100 : 0;
  $('#time').textContent = fmt(position()) + ' / ' + fmt(total);
}
media.ontimeupdate = media.onloadedmetadata = showTime;
media.onplaying = () => { errors = 0; remember(); };
media.onplay = () => $('#play').textContent = '⏸';
media.onpause = () => $('#play').textContent = '▶';
media.onended = () => playAt(index + 1);
media.onerror = () => { if (!isYT() && media.getAttribute('src')) skipBroken(); };
$('#seek').oninput = e => { if (duration()) seekTo(e.target.value / 100 * duration()); };
$('#play').onclick = () => {
  if (!queue.length) return;
  if (isYT()) return yt?.getPlayerState() === 1 ? yt.pauseVideo() : yt?.playVideo();
  media.paused ? media.play().catch(() => {}) : media.pause();
};
$('#prev').onclick = () => queue.length && playAt(index - 1);
$('#next').onclick = () => queue.length && playAt(index + 1);

// ---------- Extra controls ----------
const skip = by => { if (duration()) seekTo(Math.max(0, position() + by)); };
$('#follow').onclick = () => toggleFollow(queue[index].artist);
$('#back10').onclick = () => skip(-10);
$('#fwd10').onclick = () => skip(10);
$('#loop').onclick = () => $('#loop').classList.toggle('on', media.loop = !media.loop);
$('#speed').onchange = e => { media.playbackRate = media.defaultPlaybackRate = +e.target.value; yt?.setPlaybackRate(+e.target.value); };
$('#volume').oninput = e => { media.volume = +e.target.value; yt?.setVolume(e.target.value * 100); };
media.onclick = () => $('#play').click();
$('#full').onclick = () => media.requestFullscreen ? media.requestFullscreen() : media.webkitEnterFullscreen?.();
$('#pip').hidden = !document.pictureInPictureEnabled;
$('#pip').onclick = () => media.requestPictureInPicture().catch(() => {});
$('#quality').onchange = e => {   // switch file, keep the same position
  const at = media.currentTime, paused = media.paused;
  media.src = e.target.value;
  media.addEventListener('loadedmetadata', () => { media.currentTime = at; }, { once: true });
  if (!paused) media.play().catch(() => {});
};

// Lyrics come from LRCLIB, a free community lyrics database
let lyricsFor = '';
async function loadLyrics() {
  const t = queue[index], box = $('#lyrics');
  if (!t) { box.textContent = 'Play a song to see its lyrics.'; return; }
  const url = lyricsFor = t.url;
  box.textContent = 'Looking for lyrics…';
  const title = t.title.replace(/^\d+[\s._-]+/, '').replace(/[([].*?[)\]]/g, '').trim();
  const params = new URLSearchParams({ track_name: title });
  if (t.artist !== 'Unknown artist') params.set('artist_name', t.artist);
  let text;
  try {
    const hit = (await getJSON('https://lrclib.net/api/search?' + params)).find(x => x.plainLyrics);
    text = hit ? `${hit.trackName} – ${hit.artistName}\n\n${hit.plainLyrics}` : 'No lyrics found for this one.';
  } catch (e) { text = 'Could not load lyrics. Try again.'; }
  if (lyricsFor === url) box.textContent = text;
}
$('#lyricsBtn').onclick = () => {
  const box = $('#lyrics');
  box.hidden = !box.hidden;
  $('#lyricsBtn').classList.toggle('on', !box.hidden);
  if (!box.hidden) loadLyrics();
};

// ---------- Background and spacing ----------
['🎵','🎶','🎧','🎸','🎹','🎷','🎤','🥁'].forEach((note, i) => {
  const n = el('span', { textContent: note });
  n.style.left = (i * 12 + 4) + '%';
  n.style.animationDelay = -i * 3.1 + 's';
  $('#bg').append(n);
});
const wide = matchMedia('(min-width:900px)');   // keep the list clear of the bottom player on phones
const fit = () => document.body.style.paddingBottom = wide.matches ? '' : $('#dock').offsetHeight + 16 + 'px';
new ResizeObserver(fit).observe($('#dock'));
wide.addEventListener('change', fit);

$('#sourcePick').onchange = e => { data.source[tab] = e.target.value; views[tab] = null; $('#query').value = ''; save(); render(); };
$('#search').onsubmit = e => {
  e.preventDefault();
  const term = $('#query').value.trim();
  if (term) load(term, 'Results for "' + term + '"');
};
// Clearing the search box also brings back the default screen
$('#query').oninput = () => {
  if (!$('#query').value.trim() && views[tab]) { views[tab] = null; render(); }
};
document.querySelectorAll('nav button').forEach(b => b.onclick = () => {
  tab = b.dataset.tab;
  editing = null;
  profile = null;
  if (feed && Object.values(feed).some(v => v.failed)) feed = null;
  views.music = views.video = null;   // Music and Video always reopen on the default screen
  $('#query').value = '';
  render();
});

render();
