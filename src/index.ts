// Siki site plugin for にじげんピンクダーク (pinkdarker.com), a Discourse forum.
//
//   https://pinkdarker.com/ , /latest                 → board "-" (latest topics)
//   https://pinkdarker.com/c/<slug>/<id> , /c/<id>    → board <category id>
//   https://pinkdarker.com/t/<slug>/<id>[/<n>]        → thread <id> on its category's board
//
// Keys are the built-in interpreter's: a thread's board is its category id, so logs it
// stored still open. Reading uses Discourse's JSON API without signing in.
//
// Posts are numbered by Discourse's post_number (deleted posts leave gaps). The postId is
// Discourse's post id: an update reads the topic's post stream (ids in order) and asks
// only for the posts not stored.
//
// Writing (signed in through siki.login): replies (POST /posts) and likes
// (POST /post_actions), each with the token from /session/csrf.json.

import type {
  BoardInfo, BoardMenuCategory, BoardRef, Post, PostContext, PostDraft, PostResult, SiteContext, SitePlugin, SiteRef,
  ThreadFetchOptions, ThreadPage, ThreadRef, ThreadRow, VoteKind, VoteResult,
} from '@romtenma/siki-site-plugin-sdk'

export const HOST = 'pinkdarker.com'
const ORIGIN = `https://${HOST}`
export const LATEST = '-'
export const SITE_TITLE = 'にじげんピンクダーク'
/** The category of a topic whose category cannot be read (the built-in's fallback). */
const DEFAULT_CATEGORY = '6'
/** List pages read for a board (the built-in's board_load_atonce). */
export const BOARD_PAGES = 3
/** Post ids asked for in one request. */
export const CHUNK = 50
/** Discourse's like. */
const LIKE = 2

const ID_RE = /^\d{1,12}$/

type DPost = {
  id: number, post_number: number, username?: string, user_id?: number, created_at?: string, cooked?: string,
  reply_to_post_number?: number | null, actions_summary?: { id: number, count?: number }[],
  post_type?: number, action_code?: string,
}
type DTopic = { id: number, title?: string, category_id?: number, post_stream?: { posts?: DPost[], stream?: number[] } }

/** Category of each topic seen, so that a thread URL needs no request. */
const categoryOf = new Map<string, string>()

const decodeEntities = (s: string) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&')

export const plainText = (html: string) => decodeEntities(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const absolute = (href: string) => {
  try { return new URL(decodeEntities(href), ORIGIN).href } catch { return '' }
}

/**
 * A post's cooked HTML as Siki's body: pictures, videos and links become their URLs on
 * their own lines (Siki links them), emoji their :name:, a quote of a post in the same
 * topic >>n, and the rest plain text.
 */
export function bodyHtml(cooked: string, topicId: string): string {
  let html = cooked
    // A picture's caption (file name, size, icons) is not text of the post.
    .replace(/<div class="meta">[\s\S]*?<\/div>/g, '')
    .replace(/<a class="lightbox"[^>]*?\shref="([^"]+)"[\s\S]*?<\/a>/g, (_, href) => `\n${absolute(href)}\n`)
    .replace(/<aside class="quote[^"]*"([^>]*)>[\s\S]*?<\/aside>/g, (_, attrs: string) => {
      const post = attrs.match(/data-post="(\d+)"/)?.[1]
      const topic = attrs.match(/data-topic="(\d+)"/)?.[1]
      if (post && (!topic || topic === topicId)) return `\n>>${post}\n`
      return topic ? `\n${ORIGIN}/t/-/${topic}${post ? `/${post}` : ''}\n` : '\n'
    })
    .replace(/<aside class="onebox[^"]*"[^>]*data-onebox-src="([^"]+)"[\s\S]*?<\/aside>/g, (_, src) => `\n${absolute(src)}\n`)
    .replace(/<video[\s\S]*?<source[^>]*src="([^"]+)"[\s\S]*?<\/video>/g, (_, src) => `\n${absolute(src)}\n`)
    .replace(/<img[^>]*>/g, img => {
      if (/class="emoji/.test(img)) return img.match(/alt="([^"]*)"/)?.[1] ?? ''
      const src = img.match(/src="([^"]+)"/)?.[1]
      return src ? `\n${absolute(src)}\n` : ''
    })
    .replace(/<a\s[^>]*?\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g, (_, href: string, inner: string) => {
      const text = plainText(inner)
      // A heading's own anchor (#h-…) is not a link of the post.
      if (href.startsWith('#')) return text
      const url = absolute(href)
      // Mentions, hashtags and links to the site keep their text.
      if (!url || url.startsWith(`${ORIGIN}/u/`) || url.startsWith(`${ORIGIN}/tag/`) || url.startsWith(`${ORIGIN}/c/`) || !/^https?:/.test(url)) return text
      return text === url || decodeEntities(href) === text ? url : `${text} ${url}`
    })
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<\/(?:p|h[1-6]|li|blockquote|pre|div|tr)>/g, '\n')
  html = decodeEntities(html.replace(/<[^>]*>/g, ''))
  const lines = html.split('\n').map(l => escapeHtml(l.replace(/[\t\r]/g, ' ').replace(/ +$/, '')))
  const out: string[] = []
  for (const line of lines) {
    if (!line.trim() && (!out.length || !out[out.length - 1].trim())) continue
    out.push(line.trim() ? line : '')
  }
  while (out.length && !out[out.length - 1]) out.pop()
  return out.join('<br>')
}

export function toPost(p: DPost, topicId: string): Post {
  let body = bodyHtml(p.cooked ?? '', topicId)
  if (!body && p.action_code) body = `（${escapeHtml(p.action_code)}）`
  if (p.reply_to_post_number && p.reply_to_post_number > 0) body = `&gt;&gt;${p.reply_to_post_number}${body ? `<br>${body}` : ''}`
  const post: Post = { num: p.post_number, name: escapeHtml(p.username ?? ''), body: body || '---', postId: String(p.id) }
  const at = p.created_at ? Date.parse(p.created_at) : NaN
  if (!Number.isNaN(at)) post.postedAt = at
  if (p.user_id !== undefined && p.user_id !== null) post.id = String(p.user_id)
  post.votes = { up: p.actions_summary?.find(a => a.id === LIKE)?.count ?? 0 }
  return post
}

async function getJson<T>(ctx: SiteContext, url: string): Promise<T> {
  const res = await ctx.fetch(url, { headers: { accept: 'application/json' } })
  if (res.status === 404 || res.status === 410) throw ctx.errors.notFound()
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
  return JSON.parse(res.text) as T
}

async function topicCategory(threadkey: string, ctx: SiteContext): Promise<string> {
  const known = categoryOf.get(threadkey)
  if (known) return known
  try {
    const topic = await getJson<DTopic>(ctx, `${ORIGIN}/t/${threadkey}.json`)
    if (topic.category_id) {
      categoryOf.set(threadkey, String(topic.category_id))
      return String(topic.category_id)
    }
  } catch (e) {
    ctx.log.debug(`category of ${threadkey}: ${(e as Error).message}`)
  }
  return DEFAULT_CATEGORY
}

const boardOk = (board: string) => board === LATEST || ID_RE.test(board)

const listUrl = (board: string, page: number) => board === LATEST
  ? `${ORIGIN}/latest.json?ascending=false${page > 0 ? `&page=${page}` : ''}`
  : `${ORIGIN}/c/${board}/l/latest.json${page > 0 ? `?page=${page}` : ''}`

export function toBoardMenu(categories: { id: number, name?: string, read_restricted?: boolean }[] = []): BoardMenuCategory[] {
  const boards = [{ title: '最新トピック', url: `${ORIGIN}/latest` }]
  const seen = new Set<number>()
  for (const c of categories) {
    if (!Number.isInteger(c.id) || c.id <= 0 || seen.has(c.id) || c.read_restricted) continue
    seen.add(c.id)
    const title = plainText(c.name ?? '')
    if (!title) continue
    boards.push({ title, url: `${ORIGIN}/c/${c.id}` })
  }
  return [{ category: SITE_TITLE, boards }]
}

const plugin: SitePlugin = {
  async resolveUrl(url: URL, ctx: SiteContext): Promise<SiteRef | null> {
    if (url.hostname !== HOST && url.hostname !== `www.${HOST}`) return null
    const path = url.pathname.replace(/\/+$/, '')
    if (path === '' || path === '/latest') return { type: 'board', host: HOST, board: LATEST }
    const c = path.match(/^\/c\/(?:[\w%-]+\/){0,2}(\d{1,12})(?:\/l\/\w+)?$/)
    if (c) return { type: 'board', host: HOST, board: c[1] }
    // /t/<id>/<n> is a topic and a post; a slug is never all digits here (Discourse
    // reads it the same way).
    const t = path.match(/^\/t\/(\d{1,12})(?:\/(\d{1,6}))?$/)
      ?? path.match(/^\/t\/[\w%-]*[^\d/][\w%-]*\/(\d{1,12})(?:\/(\d{1,6}))?$/)
    if (!t) return null
    const ref: ThreadRef = { type: 'thread', host: HOST, board: await topicCategory(t[1], ctx), threadkey: t[1] }
    if (t[2] && Number(t[2]) >= 1) ref.res = Number(t[2])
    return ref
  },

  buildUrl(ref: SiteRef): string {
    if (ref.type === 'board') return ref.board === LATEST ? `${ORIGIN}/latest` : `${ORIGIN}/c/${ref.board}`
    return `${ORIGIN}/t/topic/${ref.threadkey}${ref.res && ref.res > 1 ? `/${ref.res}` : ''}`
  },

  async getBoards(ctx: SiteContext): Promise<BoardMenuCategory[]> {
    const site = await getJson<{ categories?: { id: number, name?: string, read_restricted?: boolean }[] }>(ctx, `${ORIGIN}/site.json`)
    return toBoardMenu(site.categories)
  },

  async getBoardInfo(ref: BoardRef, ctx: SiteContext): Promise<BoardInfo> {
    if (ref.board === LATEST) return { title: SITE_TITLE }
    try {
      const site = await getJson<{ categories?: { id: number, name?: string }[] }>(ctx, `${ORIGIN}/site.json`)
      const name = site.categories?.find(c => String(c.id) === ref.board)?.name
      if (name) return { title: name }
    } catch (e) {
      ctx.log.debug(`categories: ${(e as Error).message}`)
    }
    return {}
  },

  async getThreadList(ref: BoardRef, ctx: SiteContext): Promise<ThreadRow[]> {
    if (!boardOk(ref.board)) throw ctx.errors.notFound(`no board ${ref.board}`)
    type List = { users?: { id: number, username?: string }[], topic_list?: { topics?: any[], more_topics_url?: string } }
    const rows: ThreadRow[] = []
    const seen = new Set<string>()
    for (let page = 0; page < BOARD_PAGES; page++) {
      const list = await getJson<List>(ctx, listUrl(ref.board, page))
      for (const t of list.topic_list?.topics ?? []) {
        const threadkey = String(t.id)
        if (!ID_RE.test(threadkey) || seen.has(threadkey)) continue
        seen.add(threadkey)
        const category = t.category_id ? String(t.category_id) : undefined
        if (category) categoryOf.set(threadkey, category)
        const row: ThreadRow = { threadkey, title: plainText(String(t.title ?? '')) || threadkey, resCount: Number(t.highest_post_number ?? t.posts_count ?? 0) }
        const created = Date.parse(t.created_at)
        if (!Number.isNaN(created)) row.createdAt = created
        const last = Date.parse(t.last_posted_at)
        if (!Number.isNaN(last)) row.updatedAt = last
        const posterId = t.posters?.[0]?.user_id
        const author = list.users?.find(u => u.id === posterId)?.username
        if (author) row.author = author
        if (typeof t.image_url === 'string' && /^https?:\/\//.test(t.image_url)) row.thumbnail = t.image_url
        // The latest list spans categories: a thread there opens on its category's board.
        if (category && category !== ref.board) row.url = `${ORIGIN}/t/${t.slug || 'topic'}/${threadkey}`
        rows.push(row)
      }
      if (!list.topic_list?.more_topics_url) break
    }
    return rows
  },

  async getThread(ref: ThreadRef, opts: ThreadFetchOptions, ctx: SiteContext): Promise<ThreadPage> {
    if (!ID_RE.test(ref.threadkey)) throw ctx.errors.notFound()
    const topic = await getJson<DTopic>(ctx, `${ORIGIN}/t/${ref.threadkey}.json`)
    if (topic.category_id) categoryOf.set(ref.threadkey, String(topic.category_id))
    const stream = topic.post_stream?.stream ?? []
    const posts = new Map<number, DPost>()
    for (const p of topic.post_stream?.posts ?? []) posts.set(p.id, p)

    // The built-in stored Discourse's post numbers where the plugin stores post ids;
    // such a log is read again whole.
    const storedIds = opts.retry ? [] : (opts.knownPostIds ?? [])
    const fromBuiltin = storedIds.some(Boolean) && storedIds.every((id, i) => id === undefined || id === String(i + 1))
    const known = new Set(fromBuiltin ? [] : storedIds.filter((id): id is string => !!id))
    const knownCount = opts.retry || fromBuiltin ? 0 : opts.knownCount

    const wanted = stream.filter(id => !known.has(String(id)) && !posts.has(id))
    for (let i = 0; i < wanted.length; i += CHUNK) {
      const ids = wanted.slice(i, i + CHUNK)
      const more = await getJson<DTopic>(ctx, `${ORIGIN}/t/${ref.threadkey}/posts.json?${ids.map(id => `post_ids[]=${id}`).join('&')}`)
      for (const p of more.post_stream?.posts ?? []) posts.set(p.id, p)
    }

    const out: Post[] = []
    let prev = 0
    const ordered = [...posts.values()]
      .filter(p => Number.isInteger(p.post_number) && p.post_number >= 1 && !known.has(String(p.id)))
      .sort((a, b) => a.post_number - b.post_number)
    for (const p of ordered) {
      // A post number not in the stream was deleted.
      for (let gap = Math.max(prev + 1, knownCount + 1); gap < p.post_number; gap++) out.push({ num: gap, name: '', body: '', deleted: true })
      out.push(toPost(p, ref.threadkey))
      prev = Math.max(prev, p.post_number)
    }
    if (!out.length && knownCount === 0) throw ctx.errors.notFound('no posts')
    const title = plainText(topic.title ?? '')
    return { ...(title ? { title } : {}), posts: out }
  },

  post: {
    async reply(ref: ThreadRef, draft: PostDraft, ctx: PostContext): Promise<PostResult> {
      if (!ID_RE.test(ref.threadkey)) return { status: 'error', message: 'トピックの番号が正しくありません' }
      const token = await csrfToken(ctx)
      if (!token) return { status: 'error', message: 'サイトのトークンを読めませんでした' }
      const form: Record<string, string> = { topic_id: ref.threadkey, composer_open_duration_msecs: '2000' }
      // A message that starts with >>n replies to post n, as the site's reply button does.
      const m = draft.message.match(/^>>(\d{1,6})[ \t]*(?:\r?\n|$)/)
      if (m) form.reply_to_post_number = m[1]
      form.raw = m ? draft.message.slice(m[0].length) : draft.message
      const res = await ctx.send(`${ORIGIN}/posts`, { method: 'POST', headers: apiHeaders(token, ref), body: form })
      const answer = parseJson(res.text)
      if (isLoginError(res.status, answer)) return { status: 'login', message: 'PinkDark にログインしてください' }
      const errors = errorText(answer)
      if (errors) return { status: 'error', message: errors }
      if (res.status !== 200) return { status: 'error', message: `書き込めませんでした（HTTP ${res.status}）` }
      if (answer?.action === 'enqueued') return { status: 'error', message: '書き込みはサイトの承認待ちになりました' }
      const post = answer?.post ?? answer
      if (Number.isInteger(post?.post_number)) {
        return { status: 'posted', num: post.post_number, ...(Number.isInteger(post.id) ? { postId: String(post.id) } : {}) }
      }
      ctx.log.info(`reply answer: HTTP ${res.status}: ${res.text.slice(0, 200)}`)
      return { status: 'error', message: '書き込めたか確かめられませんでした。トピックを読み直して確かめてください' }
    },

    async vote(ref: ThreadRef, kind: VoteKind, ctx: PostContext): Promise<VoteResult> {
      if (kind !== 'up') throw new Error('いいねだけができます')
      if (!ref.postId || !ID_RE.test(ref.postId)) throw new Error('このレスはサイトの id がないため、いいねできません。トピックを読み直してください')
      const token = await csrfToken(ctx)
      if (!token) throw new Error('サイトのトークンを読めませんでした')
      const res = await ctx.send(`${ORIGIN}/post_actions`, {
        method: 'POST',
        headers: apiHeaders(token, ref),
        body: { id: ref.postId, post_action_type_id: String(LIKE), flag_topic: 'false' },
      })
      const answer = parseJson(res.text)
      if (isLoginError(res.status, answer)) throw new Error('PinkDark にログインしてください')
      const errors = errorText(answer)
      if (errors) throw new Error(errors)
      if (res.status !== 200) throw new Error(`いいねできませんでした（HTTP ${res.status}）`)
      const count = answer?.actions_summary?.find((a: any) => a?.id === LIKE)?.count
      return Number.isInteger(count) ? { count } : {}
    },
  },
}

export default plugin

async function csrfToken(ctx: PostContext): Promise<string | undefined> {
  const res = await ctx.fetch(`${ORIGIN}/session/csrf.json`, { headers: { accept: 'application/json', 'x-requested-with': 'XMLHttpRequest' } })
  if (res.status !== 200) return
  const token = parseJson(res.text)?.csrf
  return typeof token === 'string' && token ? token : undefined
}

function apiHeaders(token: string, ref: ThreadRef): Record<string, string> {
  return {
    'x-csrf-token': token,
    'x-requested-with': 'XMLHttpRequest',
    accept: 'application/json',
    origin: ORIGIN,
    referer: `${ORIGIN}/t/topic/${ref.threadkey}`,
  }
}

function parseJson(text: string): any {
  try { return JSON.parse(text) } catch { return undefined }
}

function isLoginError(status: number, answer: any): boolean {
  return answer?.error_type === 'not_logged_in' || (status === 403 && answer?.error_type === 'invalid_access' && !errorText(answer))
}

/** The site's error messages, one a line. */
export function errorText(answer: any): string | undefined {
  const errors = Array.isArray(answer?.errors) ? answer.errors.filter((e: unknown) => typeof e === 'string' && e) : []
  return errors.length ? errors.join('\n') : undefined
}
