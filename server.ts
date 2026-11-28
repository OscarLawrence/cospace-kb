const base = Bun.env.TERMINUS_URL;
const password = Bun.env.TERMINUS_PASSWORD;
if (!base || !password) throw new Error('TERMINUS_URL and TERMINUS_PASSWORD are required');
const documents = '/api/document/admin/knowledge';
const schema = await Bun.file(new URL('./schema.json', import.meta.url)).json();
const slug = /^[a-z][a-z0-9-]{0,63}$/;

async function db(path: string, method = 'GET', body?: unknown) {
	return fetch(new URL(path, base), { method, redirect: 'error', signal: AbortSignal.timeout(5000),
		headers: { authorization: `Basic ${btoa(`admin:${password}`)}`, 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body) });
}

async function checked(response: Response) {
	if (!response.ok) throw new Error(`TerminusDB HTTP ${response.status}: ${(await response.text()).slice(0, 1000)}`);
	return response;
}

async function read(query: Record<string, string>) {
	const response = await checked(await db(`${documents}?${new URLSearchParams({ as_list: 'true', ...query })}`));
	return { pages: await response.json() as { slug: string; title: string; body: string }[],
		revision: response.headers.get('terminusdb-data-version') };
}

async function bootstrap() {
	for (let attempt = 0; ; attempt++) {
		const ready = await db('/api/info').then(r => r.ok, () => false);
		if (ready) break;
		if (attempt >= 45) throw new Error('TerminusDB did not become ready');
		await Bun.sleep(1000);
	}
	const exists = await db(`${documents}?graph_type=schema&as_list=true`);
	if (exists.status === 404) await checked(await db('/api/db/admin/knowledge', 'POST', { label: 'Space knowledge', schema: true }));
	else await checked(exists);
	const schemaDocs = await (await checked(await db(`${documents}?graph_type=schema&as_list=true`))).json();
	if (!Array.isArray(schemaDocs) || !schemaDocs.some(doc => doc['@id'] === 'Page')) {
		await checked(await db(`${documents}?graph_type=schema&author=cospace&message=Initialize+Page+schema`, 'POST', schema));
	}
	const result = await read({ id: 'Page/home' });
	if (!result.pages.length) {
		const name = Bun.env.SPACE_NAME ?? 'this space';
		await checked(await db(`${documents}?author=cospace&message=Create+space+home`, 'POST', {
			'@type': 'Page', slug: 'home', title: `${name} home`,
			body: `# ${name}\n\nThis is the entry point for the space. Use KB search to find its documentation and decisions.`,
		}));
	}
}

if (Bun.argv[2] === 'put') {
	const [, , , id, title] = Bun.argv;
	if (!id || !slug.test(id) || !title?.trim() || title.length > 200) throw new Error('Expected a page slug and a title (up to 200 characters)');
	const body = await Bun.stdin.text();
	if (!body.trim() || body.length > 64 * 1024) throw new Error('Expected Markdown on stdin (up to 64 Ki characters)');
	await checked(await db(`${documents}?author=operator&message=${encodeURIComponent(`Update ${id}`)}&create=true`, 'PUT', {
		'@id': `Page/${id}`, '@type': 'Page', slug: id, title, body,
	}));
} else {
	await bootstrap();
	Bun.serve({ port: 3100, hostname: '0.0.0.0', async fetch(request) {
		const url = new URL(request.url);
		if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
		if (url.pathname === '/health') return Response.json({ status: 'ok' });
		try {
			if (url.pathname.startsWith('/pages/')) {
				const id = url.pathname.slice('/pages/'.length);
				if (!slug.test(id)) return Response.json({ error: 'Invalid page slug' }, { status: 400 });
				const result = await read({ id: `Page/${id}` });
				return result.pages[0] ? Response.json({ page: result.pages[0], revision: result.revision }) : Response.json({ error: 'Page not found' }, { status: 404 });
			}
			if (url.pathname === '/search') {
				const query = url.searchParams.get('q')?.trim().toLowerCase() ?? '';
				if (query.length > 200) return Response.json({ error: 'Query is too long' }, { status: 400 });
				// MVP: scan a bounded number of pages; a larger KB needs an index.
				const { pages, revision } = await read({ type: 'Page', count: '501' });
				return Response.json({ matches: pages.slice(0, 500).filter(page =>
					`${page.slug}\n${page.title}\n${page.body}`.toLowerCase().includes(query)).slice(0, 20)
					.map(({ slug, title }) => ({ slug, title })), revision, scanLimited: pages.length > 500 });
			}
			return new Response('Not found', { status: 404 });
		} catch (error) {
			console.error(error instanceof Error ? error.message : error);
			return Response.json({ error: 'Knowledge base unavailable' }, { status: 502 });
		}
	} });
}
