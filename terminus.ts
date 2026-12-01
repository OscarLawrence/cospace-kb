const base = Bun.env.TERMINUS_URL;
const password = Bun.env.TERMINUS_PASSWORD;
if (!base || !password) throw new Error('TERMINUS_URL and TERMINUS_PASSWORD are required');
export const operatorAuthorization = `Basic ${btoa(`admin:${password}`)}`;

export const documents = '/api/document/admin/knowledge';
export const slug = /^[a-z][a-z0-9-]{0,63}$/;
const versionHeader = 'terminusdb-data-version';
export type Page = { slug: string; title: string; body: string };

export function db(path: string, method = 'GET', body?: unknown, expected?: string) {
	return fetch(new URL(path, base), { method, redirect: 'error',
		// Do not abort upstream mutations and then release the single-writer queue while they may still be running.
		signal: method === 'GET' || method === 'HEAD' ? AbortSignal.timeout(5000) : undefined,
		headers: { authorization: operatorAuthorization, 'content-type': 'application/json',
			...(expected === undefined ? {} : { [versionHeader]: expected }) },
		body: body === undefined ? undefined : JSON.stringify(body) });
}

export class DbError extends Error {
	constructor(readonly status: number, readonly code?: string) {
		super(`TerminusDB HTTP ${status}${code ? ` (${code})` : ''}`);
	}
}

export async function checked(response: Response) {
	if (!response.ok) {
		const payload = await response.json().catch(() => undefined);
		const code = payload?.['api:error']?.['@type'];
		throw new DbError(response.status, typeof code === 'string' && /^api:[a-zA-Z0-9]+$/.test(code) ? code : undefined);
	}
	return response;
}

export const stale = (error: unknown) => error instanceof DbError && error.code === 'api:DataVersionMismatch';
export const revisionOf = (response: Response) => response.headers.get(versionHeader);
export function requireRevision(revision: string | null) {
	if (!revision) throw new Error('TerminusDB omitted the data revision');
	return revision;
}

export async function read<T = Page>(query: Record<string, string>, path = documents) {
	const response = await checked(await db(`${path}?${new URLSearchParams({ as_list: 'true', ...query })}`));
	return { pages: await response.json() as T[], revision: revisionOf(response) };
}

export async function pageResponse(id: string, path = documents) {
	if (!slug.test(id)) return Response.json({ error: 'Invalid page slug' }, { status: 400 });
	const { pages, revision } = await read({ id: `Page/${id}` }, path);
	return pages[0] ? Response.json({ page: pages[0], revision }) : Response.json({ error: 'Page not found' }, { status: 404 });
}

export async function searchResponse(url: URL, path = documents) {
	const query = url.searchParams.get('q')?.trim().toLowerCase() ?? '';
	if (query.length > 200) return Response.json({ error: 'Query is too long' }, { status: 400 });
	// MVP: scan a bounded number of pages; a larger KB needs an index.
	const { pages, revision } = await read({ type: 'Page', count: '501' }, path);
	return Response.json({ matches: pages.slice(0, 500).filter(page =>
		`${page.slug}\n${page.title}\n${page.body}`.toLowerCase().includes(query)).slice(0, 20)
		.map(({ slug, title }) => ({ slug, title })), revision, scanLimited: pages.length > 500 });
}

export async function ensureSchema(database: string, label: string, type: string, schema: unknown) {
	const path = `/api/document/admin/${database}`;
	const schemaQuery = `${path}?graph_type=schema&as_list=true`;
	const exists = await db(schemaQuery);
	if (exists.status === 404) await checked(await db(`/api/db/admin/${database}`, 'POST', { label, schema: true }));
	else await checked(exists);
	const schemaDocs = await (await checked(await db(schemaQuery))).json();
	if (!Array.isArray(schemaDocs) || !schemaDocs.some(doc => doc['@id'] === type)) {
		await checked(await db(`${path}?graph_type=schema&author=cospace&message=Initialize+schema`, 'POST', schema));
	}
}
