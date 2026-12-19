import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { createTestContext, readManifest, runReply, runResolveUrl, runThread, runThreadList, runVote } from '@romtenma/siki-site-plugin-sdk/testing'
import plugin, { bodyHtml, BOARD_PAGES, CHUNK, errorText } from '../src/index'

// Answers are built here in the shape of Discourse's JSON API on pinkdarker.com
// (December 2026) rather than copied, so the tests hold no one's posts.

const { manifest } = readManifest(join(__dirname, '..'))
const domains = manifest?.domains ?? []
const O = 'https://pinkdarker.com'
const latest = { type: 'board', host: 'pinkdarker.com', board: '-' } as const
const category = { type: 'board', host: 'pinkdarker.com', board: '6' } as const
const thread = { type: 'thread', host: 'pinkdarker.com', board: '6', threadkey: '131' } as const

const dpost = (n: number, extra: Record<string, unknown> = {}) => ({
  id: 9000 + n, post_number: n, username: `user${n % 3}`, user_id: 90 + (n % 3), created_at: '2026-12-08T02:03:04.000Z',
  cooked: `<p>post ${n}</p>`, reply_to_post_number: null, actions_summary: [], post_type: 1, ...extra,
})

/** A topic of the given post numbers: /t/131.json holds the stream and the first 20. */
function topicRoutes(nums: number[], extra: (n: number) => Record<string, unknown> = () => ({})) {
  const posts = nums.map(n => dpost(n, extra(n)))
  const routes: Record<string, any> = {
    [`${O}/t/131.json`]: JSON.stringify({ id: 131, title: 'テスト &amp; トピック', category_id: 6, post_stream: { posts: posts.slice(0, 20), stream: posts.map(p => p.id) } }),
  }
  const byId = new Map(posts.map(p => [p.id, p]))
  const asked: number[][] = []
  return { routes, asked, byId }
}

/** Answers /t/131/posts.json?post_ids[]=… from the topic. */
function withPosts(t: ReturnType<typeof topicRoutes>) {
  return new Proxy(t.routes, {
    get(target, key) {
      if (typeof key === 'string' && key.startsWith(`${O}/t/131/posts.json?`)) {
        const ids = [...new URL(key).searchParams.getAll('post_ids[]')].map(Number)
        t.asked.push(ids)
        return JSON.stringify({ post_stream: { posts: ids.map(id => t.byId.get(id)).filter(Boolean) } })
      }
      return target[key as string]
    },
  })
}

test('package.json is a valid manifest that writes replies and likes after signing in', () => {
  assert.deepEqual(readManifest(join(__dirname, '..')).errors, [])
  assert.deepEqual(domains, ['pinkdarker.com'])
  assert.deepEqual(manifest?.post, { reply: true, votes: ['up'] })
  assert.equal(manifest?.login?.[0].cookie, '_t')
})

test('the latest list, categories and topics resolve; a topic finds its category', async () => {
  const ctx = createTestContext({ routes: { [`${O}/t/470.json`]: JSON.stringify({ id: 470, category_id: 5 }) } })
  const resolve = async (url: string) => {
    const { ref, error } = await runResolveUrl(plugin, url, ctx, domains)
    assert.equal(error, undefined, url)
    return ref
  }
  assert.deepEqual(await resolve(`${O}/`), latest)
  assert.deepEqual(await resolve(`${O}/latest`), latest)
  assert.deepEqual(await resolve(`${O}/c/kakuni/6`), category)
  assert.deepEqual(await resolve(`${O}/c/kakuni/6/l/top`), category)
  assert.deepEqual(await resolve(`${O}/c/6`), category)
  assert.deepEqual(await resolve(`${O}/t/topic/470`), { type: 'thread', host: 'pinkdarker.com', board: '5', threadkey: '470' })
  assert.deepEqual(await resolve(`${O}/t/topic/470/12`), { type: 'thread', host: 'pinkdarker.com', board: '5', threadkey: '470', res: 12 })
  assert.deepEqual(await resolve(`${O}/t/470/12`), { type: 'thread', host: 'pinkdarker.com', board: '5', threadkey: '470', res: 12 })
  assert.equal(ctx.requests.length, 1, 'the category is asked once')
  // A topic that cannot be read goes to the built-in's default category.
  assert.equal((await resolve(`${O}/t/topic/999`))?.board, '6')
  for (const url of [`${O}/u/someone`, `${O}/search?q=x`, 'https://example.com/t/topic/1']) {
    assert.equal((await runResolveUrl(plugin, url, ctx, domains)).ref, null, url)
  }
  assert.equal(plugin.buildUrl(latest), `${O}/latest`)
  assert.equal(plugin.buildUrl(category), `${O}/c/6`)
  assert.equal(plugin.buildUrl(thread), `${O}/t/topic/131`)
  assert.equal(plugin.buildUrl({ ...thread, res: 5 }), `${O}/t/topic/131/5`)
})

const topic = (id: number, cat: number, extra: Record<string, unknown> = {}) => ({
  id, title: `topic ${id} &amp; more`, slug: 'topic', posts_count: 10, highest_post_number: 12, category_id: cat,
  created_at: '2026-01-02T03:04:05.000Z', last_posted_at: '2026-12-08T02:03:04.000Z', posters: [{ user_id: 7 }], ...extra,
})

test('lists read three pages; the latest list opens topics in their category', async () => {
  const page = (topics: unknown[], more = true) => JSON.stringify({ users: [{ id: 7, username: 'starter' }], topic_list: { topics, ...(more ? { more_topics_url: '/latest?page=x' } : {}) } })
  const ctx = createTestContext({ routes: {
    [`${O}/latest.json?ascending=false`]: page([topic(451, 6, { image_url: 'https://pinkdarker.com/uploads/x.jpeg' }), topic(12, 5)]),
    [`${O}/latest.json?ascending=false&page=1`]: page([topic(451, 6)]),
    [`${O}/latest.json?ascending=false&page=2`]: page([], false),
    [`${O}/c/6/l/latest.json`]: page([topic(451, 6)], false),
    [`${O}/site.json`]: JSON.stringify({ categories: [{ id: 6, name: '半角二次元' }] }),
  } })
  const { rows, warnings } = await runThreadList(plugin, latest, ctx)
  assert.deepEqual(warnings, [])
  assert.deepEqual(rows[0], {
    threadkey: '451', title: 'topic 451 & more', resCount: 12, createdAt: Date.parse('2026-01-02T03:04:05Z'), updatedAt: Date.parse('2026-12-08T02:03:04Z'),
    author: 'starter', thumbnail: 'https://pinkdarker.com/uploads/x.jpeg', url: `${O}/t/topic/451`,
  })
  assert.equal(rows.length, 2)
  assert.equal(ctx.requests.length, BOARD_PAGES)
  const cat = await runThreadList(plugin, category, ctx)
  assert.equal(cat.rows[0].url, undefined, 'a topic of this category opens here')
  assert.equal(ctx.requests.length, BOARD_PAGES + 1, 'a list without more pages stops')
  assert.deepEqual(await plugin.getBoardInfo!(category, ctx), { title: '半角二次元' })
  assert.deepEqual(await plugin.getBoardInfo!(latest, ctx), { title: 'にじげんピンクダーク' })
  // The topic's category is known from the list: no request.
  const before = ctx.requests.length
  assert.equal((await plugin.resolveUrl(new URL(`${O}/t/topic/12`), ctx))?.board, '5')
  assert.equal(ctx.requests.length, before)
})

test('posts carry their post number, poster, likes and the site id; replies get >>n and deleted numbers stay', async () => {
  const nums = [...Array.from({ length: 4 }, (_, i) => i + 1), 6, 7]
  const t = topicRoutes(nums, n => ({
    ...(n === 3 ? { reply_to_post_number: 2, actions_summary: [{ id: 2, count: 4 }] } : {}),
  }))
  const ctx = createTestContext({ routes: withPosts(t) })
  const { page, warnings } = await runThread(plugin, thread, ctx)
  assert.deepEqual(warnings, [])
  assert.equal(page.title, 'テスト & トピック')
  assert.deepEqual(page.posts[0], { num: 1, name: 'user1', body: 'post 1', postId: '9001', postedAt: Date.parse('2026-12-08T02:03:04Z'), id: '91', votes: { up: 0 } })
  assert.equal(page.posts[2].body, '&gt;&gt;2<br>post 3')
  assert.deepEqual(page.posts[2].votes, { up: 4 })
  assert.deepEqual(page.posts[4], { num: 5, name: '', body: '', deleted: true })
  assert.equal(page.posts.at(-1)?.num, 7)
  assert.deepEqual(ctx.requests.map(r => r.url), [`${O}/t/131.json`], 'twenty posts come with the topic')
})

test('a long topic asks for the rest by id; an update asks only for posts not stored', async () => {
  const nums = Array.from({ length: 130 }, (_, i) => i + 1)
  let t = topicRoutes(nums)
  let ctx = createTestContext({ routes: withPosts(t) })
  let { page } = await runThread(plugin, thread, ctx)
  assert.equal(page.posts.length, 130)
  assert.deepEqual(t.asked.map(ids => ids.length), [CHUNK, CHUNK, 10])

  t = topicRoutes(nums)
  ctx = createTestContext({ routes: withPosts(t) })
  const stored = nums.slice(0, 125).map(n => String(9000 + n))
  ;({ page } = await runThread(plugin, thread, ctx, { knownCount: 125, knownPostIds: stored }))
  assert.deepEqual(t.asked, [[9126, 9127, 9128, 9129, 9130]])
  assert.deepEqual(page.posts.map(p => p.num), [126, 127, 128, 129, 130])

  // A log the built-in stored holds post numbers, not ids: it is read again whole.
  t = topicRoutes(nums)
  ctx = createTestContext({ routes: withPosts(t) })
  ;({ page } = await runThread(plugin, thread, ctx, { knownCount: 125, knownPostIds: nums.slice(0, 125).map(String) }))
  assert.equal(page.posts.length, 130)

  ctx = createTestContext()
  await assert.rejects(runThread(plugin, { ...thread, threadkey: '9' }, ctx), /not_found|not found|404/i)
})

test('bodies: pictures, quotes, links, emoji and headings', () => {
  const cooked = `<h1><a name="h-1" class="anchor" href="#h-1"></a>見出し</h1>
<p><div class="lightbox-wrapper"><a class="lightbox" href="https://pinkdarker.com/uploads/default/original/1X/abc.jpeg" data-download-href="https://pinkdarker.com/uploads/default/abc" title="abc"><img src="https://pinkdarker.com/uploads/default/optimized/1X/abc_2_257x360.jpeg" alt="abc"><div class="meta">
<svg class="fa d-icon"><use href="#far-image"></use></svg><span class="filename">abc</span><span class="informations">858×1200 120 KB</span>
</div></a></div><br>
本文 &amp; <img src="https://pinkdarker.com/images/emoji/twitter/heart.png?v=12" title=":heart:" class="emoji" alt=":heart:"></p>
<aside class="quote no-group" data-username="user1" data-post="3" data-topic="131">
<div class="title">user1:</div><blockquote><p>引用</p></blockquote></aside>
<aside class="quote" data-post="2" data-topic="77"><blockquote><p>別のトピック</p></blockquote></aside>
<p><a class="mention" href="/u/user1">@user1</a> <a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a> <a href="https://example.com/x">説明</a></p>`
  assert.equal(bodyHtml(cooked, '131'), [
    '見出し',
    '',
    'https://pinkdarker.com/uploads/default/original/1X/abc.jpeg',
    '',
    '本文 &amp; :heart:',
    '',
    '&gt;&gt;3',
    '',
    'https://pinkdarker.com/t/-/77/2',
    '',
    '@user1 https://example.com/a?b=1&amp;c=2 説明 https://example.com/x',
  ].join('<br>'))
  assert.equal(errorText({ errors: ['a', 'b'] }), 'a\nb')
  assert.equal(errorText({}), undefined)
})

const csrf = { [`${O}/session/csrf.json`]: JSON.stringify({ csrf: 'TOKEN' }) }

test('a reply sends the text with the token; a leading >>n replies to that post', async () => {
  const ctx = createTestContext({ domains, routes: { ...csrf, [`POST ${O}/posts`]: JSON.stringify({ id: 9425, post_number: 425 }) } })
  const { result, warnings } = await runReply(plugin, thread, ctx, { name: 'x', mail: 'sage', message: '>>24\nこんにちは\n>>3 も' }, domains)
  assert.deepEqual(warnings, [])
  assert.deepEqual(result, { status: 'posted', num: 425, postId: '9425' })
  assert.equal(ctx.sends.length, 1)
  assert.equal(ctx.sends[0].url, `${O}/posts`)
  assert.deepEqual(ctx.sends[0].init.body, { topic_id: '131', composer_open_duration_msecs: '2000', reply_to_post_number: '24', raw: 'こんにちは\n>>3 も' })
  assert.equal(ctx.sends[0].init.headers?.['x-csrf-token'], 'TOKEN')
  assert.equal(ctx.sends[0].init.headers?.['x-requested-with'], 'XMLHttpRequest')
})

test('signing in, the site errors, review and unknown answers', async () => {
  const answer = (status: number, body: unknown) => createTestContext({ domains, routes: { ...csrf, [`POST ${O}/posts`]: { status, text: JSON.stringify(body) } } })
  let ctx = answer(403, { errors: ['ログインしてください'], error_type: 'not_logged_in' })
  assert.equal((await runReply(plugin, thread, ctx, { message: 'x' }, domains)).result?.status, 'login')
  ctx = answer(422, { errors: ['本文が短すぎます'] })
  assert.deepEqual((await runReply(plugin, thread, ctx, { message: 'x' }, domains)).result, { status: 'error', message: '本文が短すぎます' })
  ctx = answer(200, { action: 'enqueued', pending_post: {} })
  assert.deepEqual((await runReply(plugin, thread, ctx, { message: 'x' }, domains)).result, { status: 'error', message: '書き込みはサイトの承認待ちになりました' })
  ctx = answer(200, { something: 1 })
  assert.equal((await runReply(plugin, thread, ctx, { message: 'x' }, domains)).result?.status, 'error')
  assert.match(String(ctx.logs.at(-1)?.args[0]), /reply answer/)
  ctx = createTestContext({ domains })
  assert.equal((await runReply(plugin, thread, ctx, { message: 'x' }, domains)).result?.status, 'error')
  assert.equal(ctx.sends.length, 0, 'nothing is sent without the token')
})

test('a like sends the post id and returns the new count', async () => {
  let ctx = createTestContext({ domains, routes: { ...csrf, [`POST ${O}/post_actions`]: JSON.stringify({ id: 9003, actions_summary: [{ id: 2, count: 5, acted: true }] }) } })
  assert.deepEqual(await runVote(plugin, { ...thread, res: 3, postId: '9003' }, 'up', ctx, 4), { count: 5, warnings: [] })
  assert.deepEqual(ctx.sends[0].init.body, { id: '9003', post_action_type_id: '2', flag_topic: 'false' })

  ctx = createTestContext({ domains, routes: { ...csrf, [`POST ${O}/post_actions`]: { status: 403, text: JSON.stringify({ errors: ['既にいいねしています'], error_type: 'invalid_access' }) } } })
  await assert.rejects(runVote(plugin, { ...thread, res: 3, postId: '9003' }, 'up', ctx), /既にいいねしています/)
  await assert.rejects(runVote(plugin, { ...thread, res: 3 }, 'up', ctx), /id がない/)
})

test('getBoards lists latest topics and public categories from site.json', async () => {
  const ctx = createTestContext({
    domains,
    routes: {
      [`${O}/site.json`]: JSON.stringify({
        categories: [
          { id: 6, name: '半角二次元' },
          { id: 7, name: '管理者専用', read_restricted: true },
          { id: 5, name: '雑談 &amp; 交流' },
        ],
      }),
    },
  })
  const menu = await plugin.getBoards!(ctx)
  assert.deepEqual(menu, [{
    category: 'にじげんピンクダーク',
    boards: [
      { title: '最新トピック', url: `${O}/latest` },
      { title: '半角二次元', url: `${O}/c/6` },
      { title: '雑談 & 交流', url: `${O}/c/5` },
    ],
  }])
})
