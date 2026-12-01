import { timingSafeEqual } from 'node:crypto';
import { checked, db, documents, ensureSchema, operatorAuthorization, pageResponse, read, searchResponse, slug } from './terminus';
import { bootstrapTaskState, handleTasks } from './tasks';

const port = Number(Bun.env.KB_PORT ?? 3100);
const operatorPages = '/internal/operator/pages/';
let writeTail = Promise.resolve();
function serializeWrite<T>(run: () => Promise<T>): Promise<T> {
	// The pinned TerminusDB can acknowledge concurrent transactions with the same expected revision.
	// One KB process is the writer for its database; include legacy operator edits in that queue.
	const result = writeTail.then(run);
	writeTail = result.then(() => undefined, () => undefined);
	return result;
}

async function bootstrap() {
	for (let attempt = 0; ; attempt++) {
		const ready = await db('/api/info').then(r => r.ok, () => false);
		if (ready) break;
		if (attempt >= 45) throw new Error('TerminusDB did not become ready');
		await Bun.sleep(1000);
	}
	await ensureSchema('knowledge', 'Space knowledge', 'Page', await Bun.file(new URL('./schema.json', import.meta.url)).json());
	const result = await read({ id: 'Page/home' });
	if (!result.pages.length) {
		const name = Bun.env.SPACE_NAME ?? 'this space';
		await checked(await db(`${documents}?author=cospace&message=Create+space+home`, 'POST', {
			'@type': 'Page', slug: 'home', title: `${name} home`,
			body: `# ${name}\n\nThis is the entry point for the space. Use KB search to find its documentation and decisions.`,
		}));
	}
	await bootstrapTaskState();
}

if (Bun.argv[2] === 'put') {
	const [, , , id, title] = Bun.argv;
	if (!id || !slug.test(id) || !title?.trim() || title.length > 200) throw new Error('Expected a page slug and a title (up to 200 characters)');
	const body = await Bun.stdin.text();
	if (!body.trim() || body.length > 64 * 1024) throw new Error('Expected Markdown on stdin (up to 64 Ki characters)');
	const response = await fetch(`http://127.0.0.1:${port}${operatorPages}${id}`, { method: 'PUT', redirect: 'error',
		headers: { authorization: operatorAuthorization, 'content-type': 'application/json' }, body: JSON.stringify({ title, body }) });
	if (!response.ok) throw new Error(`KB operator page write failed (HTTP ${response.status})`);
} else {
	await bootstrap();
	Bun.serve({ port, hostname: '0.0.0.0', async fetch(request, server) {
		const url = new URL(request.url);
		try {
			if (url.pathname.startsWith(operatorPages) && request.method === 'PUT') {
				const actual = Buffer.from(request.headers.get('authorization') ?? '');
				const expected = Buffer.from(operatorAuthorization);
				if (server.requestIP(request)?.address !== '127.0.0.1' || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
					return new Response('Not found', { status: 404 });
				}
				if (Bun.env.KB_TASKS_REQUIRE_REVIEW === '1') {
					return Response.json({ error: 'Update KB main through a reviewed task merge' }, { status: 409 });
				}
				const id = url.pathname.slice(operatorPages.length);
				const { title, body } = await request.json().catch(() => undefined) ?? {};
				if (!slug.test(id) || typeof title !== 'string' || !title.trim() || title.length > 200 ||
					typeof body !== 'string' || !body.trim() || body.length > 64 * 1024) return new Response('Invalid page', { status: 400 });
				return await serializeWrite(async () => {
					await checked(await db(`${documents}?author=operator&message=${encodeURIComponent(`Update ${id}`)}&create=true`, 'PUT', {
						'@id': `Page/${id}`, '@type': 'Page', slug: id, title, body,
					}));
					return new Response(null, { status: 204 });
				});
			}
			if (url.pathname === '/tasks' || url.pathname.startsWith('/tasks/')) {
				return await handleTasks(request, url, serializeWrite);
			}
			if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
			if (url.pathname === '/health') return Response.json({ status: 'ok' });
			if (url.pathname.startsWith('/pages/')) return await pageResponse(url.pathname.slice('/pages/'.length));
			if (url.pathname === '/search') return await searchResponse(url);
			return new Response('Not found', { status: 404 });
		} catch (error) {
			console.error(error instanceof Error ? error.message : error);
			return Response.json({ error: 'Knowledge base unavailable' }, { status: 502 });
		}
	} });
}
