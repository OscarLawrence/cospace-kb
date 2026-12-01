const { TERMINUS_URL: base, TERMINUS_PASSWORD: password, TERMINUS_SPACE_ORG: org } = Bun.env;
if (!base || !password || !org || !/^space-[a-z0-9-]+$/.test(org)) {
	throw new Error('TERMINUS_URL, TERMINUS_PASSWORD, and TERMINUS_SPACE_ORG (space-<id>) are required');
}
export const spaceOrg: string = org;
export const serviceUser = 'cospace-kb';
export const authorization = (user: string, secret: string) => `Basic ${btoa(`${user}:${secret}`)}`;
export const operatorAuthorization = authorization(serviceUser, password);

export let knowledge: string;
export let documents: string;
export let taskDocuments: string;
export const slug = /^[a-z][a-z0-9-]{0,63}$/;
const versionHeader = 'terminusdb-data-version';
export type Page = { slug: string; title: string; body: string };
export const databases = ['knowledge', 'knowledge_tasks'] as const;

export function client(auth: string) {
	return (path: string, method = 'GET', body?: unknown, expected?: string) => fetch(new URL(path, base), { method, redirect: 'error',
		// Do not abort upstream mutations and then release the single-writer queue while they may still be running.
		signal: method === 'GET' || method === 'HEAD' ? AbortSignal.timeout(5000) : undefined,
		headers: { authorization: auth, 'content-type': 'application/json',
			...(expected === undefined ? {} : { [versionHeader]: expected }) },
		body: body === undefined ? undefined : JSON.stringify(body) });
}
export const db = client(operatorAuthorization);

export async function waitForTerminus(request: typeof db) {
	for (let attempt = 0; ; attempt++) {
		const ready = await request('/api/ok').then(async res => { await res.body?.cancel(); return res.ok; }, () => false);
		if (ready) return;
		if (attempt >= 45) throw new Error('TerminusDB did not become ready');
		await Bun.sleep(1000);
	}
}

export type Database = { path: string; '@id': string; state: string };
export async function listDatabases(request: typeof db) {
	return await (await checked(await request('/api/db?verbose=true'))).json() as Database[];
}

export async function useProvisionedDatabases() {
	await waitForTerminus(db);
	const visible = await listDatabases(db);
	const orgs = ['admin', spaceOrg].filter(org => visible.some(({ path }) => databases.some(name => path === `${org}/${name}`)));
	const org = orgs[0];
	if (orgs.length !== 1 || !databases.every(name => visible.some(({ path, state }) => path === `${org}/${name}` && state === 'finalized'))) {
		throw new Error('KB service account cannot see exactly one provisioned KB layout; run the KB bootstrap');
	}
	knowledge = `${org}/knowledge`;
	documents = `/api/document/${knowledge}`;
	taskDocuments = `/api/document/${org}/knowledge_tasks`;
	for (const path of [documents, taskDocuments]) await checked(await db(path, 'HEAD'));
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
