const text_ = (v, max = 200) => typeof v === 'string' ? v.slice(0, max) : '';
const list = (v, max) => Array.isArray(v) ? v.slice(0, max) : [];
const link = v => /^https:\/\/([a-z0-9-]+\.)*(archive\.org|youtube\.com|ytimg\.com)\//i.test(v) ? text_(v, 1000) : '';
const picture = v => /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(v) && v.length < 200_000 ? v : '';

const track = t => ({
  type: t?.type === 'video' ? 'video' : 'music',
  url: link(t?.url), img: link(t?.img), title: text_(t?.title), artist: text_(t?.artist),
  length: Number(t?.length) || 0,
  ...(/^[\w-]{1,20}$/.test(t?.yt) ? { yt: t.yt } : {}),
  ...(Array.isArray(t?.sources) ? { sources: list(t.sources, 10)
    .map(x => ({ url: link(x?.url), label: text_(x?.label, 40) })).filter(x => x.url) } : {})
});
const tracks = (v, max) => list(v, max).map(track).filter(t => t.url);
const pairs = (v, max, fix) => Object.fromEntries(Object.entries(v || {}).slice(0, max)
  .filter(([k]) => !['__proto__', 'constructor', 'prototype'].includes(k))
  .map(([k, x]) => [text_(k), fix(x)]));

export const clean = d => ({
  liked: tracks(d.liked, 1000),
  playlists: list(d.playlists, 100).map(p => ({
    name: text_(p?.name, 40), image: picture(p?.image), tracks: tracks(p?.tracks, 500) })),
  history: tracks(d.history, 50),
  plays: pairs(d.plays, 500, n => Number(n) || 0),
  follows: list(d.follows, 200).map(a => text_(a)).filter(Boolean),
  faces: pairs(d.faces, 200, link),
  source: pairs(d.source, 2, v => v === 'youtube' ? 'youtube' : 'archive')
});

