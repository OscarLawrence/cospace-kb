import { timingSafeEqual } from 'node:crypto';
import { checked, db, DbError, documents, ensureSchema, pageResponse, read, requireRevision,
	revisionOf, searchResponse, slug, stale, type Page } from './terminus';

const token = Bun.env.KB_TASK_TOKEN;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const branchRevision = /^branch:[a-z0-9]{1,128}$/;
const repo = `${documents}/local/_commits`;
const state = '/api/document/admin/knowledge_tasks';
const stateType = 'TaskRecord';
const diffPageLimit = 500;
const diffSnapshotBytes = 8 * 1024 * 1024;
const diffOutputBytes = 1024 * 1024;
const branchPath = (name: string) => `${documents}/local/branch/${name}`;
const branchDoc = (name: string) => `Branch/${name}`;
const branchRef = (name: string, head: string) => ({ '@id': branchDoc(name), '@type': 'Branch', name, head });
const revisionFromHead = (head: string) => `branch:${head.split('/').at(-1)}`;

class TaskError extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}
function reject(status: number, message: string): never { throw new TaskError(status, message); }
const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const version = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function revision(value: unknown, field: string) {
	if (typeof value !== 'string' || !branchRevision.test(value)) reject(400, `Invalid ${field}`);
	return value;
}

async function json(request: Request) {
	const payload: unknown = await request.json().catch(() => undefined);
	if (!record(payload)) reject(400, 'Expected a JSON object');
	return payload;
}

async function retryCas<T>(action: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try { return await action(); }
		catch (error) {
			if (!stale(error)) throw error;
			if (attempt === 7) reject(409, 'Concurrent update; try again');
		}
	}
}

type Ref = { name: string; head: string };
async function refs(...names: string[]) {
	const result = await read<Ref>({ ids: JSON.stringify(names.map(branchDoc)) }, repo);
	return { heads: new Map(result.pages.map(doc => [doc.name, doc.head])), revision: requireRevision(result.revision) };
}

async function writeRefs(expected: string, message: string, ...updates: ReturnType<typeof branchRef>[]) {
	await checked(await db(`${repo}?${new URLSearchParams({ create: 'true', author: 'cospace', message })}`, 'PUT', updates, expected));
}

async function descendsFrom(head: string, base: string, expected: string) {
	if (head === base) return true;
	const response = await checked(await db('/api/woql/admin/knowledge/local/_commits', 'POST', { query: {
		'@type': 'Path', subject: { node: head }, object: { node: base },
		pattern: { '@type': 'PathPlus', plus: { '@type': 'PathPredicate', predicate: 'parent' } },
	} }, expected));
	const { bindings } = await response.json();
	return Array.isArray(bindings) && bindings.length > 0;
}

function getHead(heads: Map<string, string>, name: string) {
	const head = heads.get(name);
	if (!head) reject(404, 'Task branch not found');
	return head;
}

async function branch(name: string, origin: string, base: string) {
	return retryCas(async () => {
		const { heads, revision } = await refs('main', name, origin);
		const existing = heads.get(name);
		if (existing) {
			if (revisionFromHead(getHead(heads, origin)) !== base) reject(409, 'Task branch has a different base');
			return { revision: revisionFromHead(existing) };
		}
		if (heads.has(origin)) throw new Error('TerminusDB task branch metadata is inconsistent');
		const main = heads.get('main');
		if (!main) throw new Error('TerminusDB main branch is missing');
		if (revisionFromHead(main) !== base) reject(409, 'Main revision has changed');
		await writeRefs(revision, 'Create task branch', branchRef(name, main), branchRef(origin, main));
		return { revision: base };
	});
}

async function merge(name: string, origin: string, receipt: string, base: string, candidate: string, apply: boolean) {
	return retryCas(async () => {
		const { heads, revision } = await refs('main', name, origin, receipt);
		const initial = heads.get(origin);
		const applied = heads.get(receipt);
		const sameBase = initial !== undefined && revisionFromHead(initial) === base;
		if (applied && sameBase && revisionFromHead(applied) === candidate) return { revision: candidate };
		if (!apply) reject(404, 'Merge not applied');
		const head = getHead(heads, name);
		if (!initial || !sameBase || applied) reject(409, 'Merge does not match the task base or existing receipt');
		if (heads.get('main') !== initial) reject(409, 'Main revision has changed');
		if (revisionFromHead(head) !== candidate) reject(409, 'Task branch revision has changed');
		if (!await descendsFrom(head, initial, revision)) reject(409, 'Task branch cannot be fast-forward merged');
		// A single repository CAS guards both heads and atomically installs the receipt.
		await writeRefs(revision, 'Land reviewed task', branchRef('main', head), branchRef(receipt, head));
		return { revision: candidate };
	});
}

async function diffSnapshot(path: string, expected: string) {
	const query = new URLSearchParams({ type: 'Page', as_list: 'true', count: String(diffPageLimit + 1) });
	const response = await checked(await db(`${path}?${query}`, 'GET', undefined, expected));
	if (requireRevision(revisionOf(response)) !== expected) {
		await response.body?.cancel();
		reject(409, 'Page snapshot revision has changed');
	}
	if (!response.body) throw new Error('TerminusDB omitted the page snapshot');
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.byteLength;
		if (bytes > diffSnapshotBytes) {
			await reader.cancel();
			reject(413, 'Page snapshot exceeds 8 MiB');
		}
		chunks.push(value);
	}
	const pages: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
	if (!Array.isArray(pages)) throw new Error('TerminusDB returned an invalid page snapshot');
	if (pages.length > diffPageLimit) reject(413, 'Page snapshot exceeds 500 pages');
	const bySlug = new Map<string, Page>();
	for (const page of pages) {
		if (!record(page) || typeof page.slug !== 'string' || typeof page.title !== 'string' ||
			typeof page.body !== 'string' || bySlug.has(page.slug)) throw new Error('TerminusDB returned an invalid page');
		const { slug, title, body } = page;
		bySlug.set(slug, { slug, title, body });
	}
	return bySlug;
}

async function diff(name: string, origin: string, base: string, candidate: string) {
	async function guard(initial: boolean) {
		const { heads } = await refs('main', origin, name);
		const head = initial ? getHead(heads, name) : heads.get(name);
		const original = heads.get(origin);
		if (!original || revisionFromHead(original) !== base || heads.get('main') !== original) {
			reject(409, 'Main revision or task base has changed');
		}
		if (!head || revisionFromHead(head) !== candidate) reject(409, 'Task branch revision has changed');
	}
	await guard(true);
	const prefix = '{"changes":[', suffix = ']}';
	const changes: string[] = [];
	let bytes = prefix.length + suffix.length;
	if (base !== candidate) {
		const beforePages = await diffSnapshot(documents, base);
		const afterPages = await diffSnapshot(branchPath(name), candidate);
		for (const slug of [...new Set([...beforePages.keys(), ...afterPages.keys()])].sort()) {
			const before = beforePages.get(slug) ?? null, after = afterPages.get(slug) ?? null;
			if (before && after && before.title === after.title && before.body === after.body) continue;
			const change = JSON.stringify({ slug, before, after });
			bytes += Buffer.byteLength(change) + (changes.length ? 1 : 0);
			if (bytes > diffOutputBytes) reject(413, 'Page diff exceeds 1 MiB');
			changes.push(change);
		}
		// Check both heads in one repository read, after the exact-version scans and diff.
		await guard(false);
	}
	return new Response(prefix + changes.join(',') + suffix, {
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
	});
}

type TaskDoc = { payload: string; version: number };
export async function bootstrapTaskState() {
	if (token) await ensureSchema('knowledge_tasks', 'Space task workflow state', stateType, [{
		'@id': stateType, '@type': 'Class', '@key': { '@type': 'Lexical', '@fields': ['taskId'] },
		taskId: 'xsd:string', version: 'xsd:integer', payload: 'xsd:string',
	}]);
}

async function putTask(id: string, body: Record<string, unknown>) {
	const { task, expectedVersion } = body;
	if (!record(task) || typeof task.id !== 'string' || task.id.toLowerCase() !== id ||
		!version(task.version) || !(expectedVersion === null || version(expectedVersion))) {
		reject(400, 'Invalid task, task version, or expectedVersion');
	}
	if (expectedVersion !== null && task.version !== expectedVersion + 1) reject(400, 'Task version must advance by one');
	const payload = JSON.stringify(task);
	if (Buffer.byteLength(payload) > 1024 * 1024) reject(413, 'Task record exceeds 1 MiB');
	return retryCas(async () => {
		const docId = `${stateType}/${id}`;
		const result = await read<TaskDoc>({ id: docId }, state);
		if ((result.pages[0]?.version ?? null) !== expectedVersion) reject(409, 'Task version has changed');
		await checked(await db(`${state}?create=true&author=cospace&message=Checkpoint+task`, 'PUT', {
			'@id': docId, '@type': stateType, taskId: id, version: task.version, payload,
		}, requireRevision(result.revision)));
		return { task };
	});
}

function methodNotAllowed(allow: string) {
	return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: allow } });
}

export async function handleTasks(request: Request, url: URL, serializeWrite: <T>(run: () => Promise<T>) => Promise<T>): Promise<Response> {
	if (!token) return Response.json({ error: 'Task workflow is disabled' }, { status: 503 });
	const expected = Buffer.from(`Bearer ${token}`);
	const supplied = Buffer.from(request.headers.get('authorization') ?? '');
	if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
		return Response.json({ error: 'Unauthorized' }, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
	}
	try {
		const { method } = request;
		const [, , rawId, route, page, ...rest] = url.pathname.split('/');
		if (rawId === undefined) {
			if (method !== 'GET') return methodNotAllowed('GET');
			const { pages } = await read<TaskDoc>({ type: stateType }, state);
			return Response.json({ tasks: pages.map(doc => JSON.parse(doc.payload)) });
		}
		if (rawId === 'base' && route === undefined) {
			if (method !== 'GET') return methodNotAllowed('GET');
			const response = await checked(await db(documents, 'HEAD'));
			return Response.json({ revision: requireRevision(revisionOf(response)) });
		}
		if (!uuid.test(rawId)) reject(400, 'Invalid task ID (expected a UUID)');
		const id = rawId.toLowerCase();
		const name = `task-${id}`, origin = `task-base-${id}`, receipt = `task-merged-${id}`;
		if (route === undefined) {
			if (method === 'PUT') {
				const body = await json(request);
				return Response.json(await serializeWrite(() => putTask(id, body)));
			}
			if (method !== 'GET') return methodNotAllowed('GET, PUT');
			const { pages } = await read<TaskDoc>({ id: `${stateType}/${id}` }, state);
			if (!pages[0]) reject(404, 'Task not found');
			return Response.json({ task: JSON.parse(pages[0].payload) });
		}
		if (route === 'branch' && page === undefined) {
			if (method === 'PUT') {
				const base = revision((await json(request)).base, 'base');
				return Response.json(await serializeWrite(() => branch(name, origin, base)));
			}
			if (method !== 'GET') return methodNotAllowed('GET, PUT');
			const { heads } = await refs(name);
			return Response.json({ revision: revisionFromHead(getHead(heads, name)) });
		}
		if (route === 'merge' && page === undefined) {
			if (method !== 'GET' && method !== 'POST') return methodNotAllowed('GET, POST');
			const body = method === 'POST' ? await json(request) : Object.fromEntries(url.searchParams);
			const base = revision(body.base, 'base'), candidate = revision(body.candidate, 'candidate');
			return Response.json(method === 'POST' ? await serializeWrite(() => merge(name, origin, receipt, base, candidate, true)) :
				await merge(name, origin, receipt, base, candidate, false));
		}
		if (route === 'diff' && page === undefined) {
			if (method !== 'GET') return methodNotAllowed('GET');
			const base = revision(url.searchParams.get('base'), 'base');
			const candidate = revision(url.searchParams.get('candidate'), 'candidate');
			return await diff(name, origin, base, candidate);
		}
		if (route === 'search' && page === undefined) {
			if (method !== 'GET') return methodNotAllowed('GET');
			return await searchResponse(url, branchPath(name));
		}
		if (route === 'pages' && page !== undefined && !rest.length) {
			if (method === 'GET') return await pageResponse(page, branchPath(name));
			if (method !== 'PUT') return methodNotAllowed('GET, PUT');
			if (!slug.test(page)) reject(400, 'Invalid page slug');
			const { title, body, expectedRevision } = await json(request);
			if (typeof title !== 'string' || !title.trim() || title.length > 200 ||
				typeof body !== 'string' || !body.trim() || body.length > 64 * 1024) reject(400, 'Invalid page title or Markdown body');
			const expected = revision(expectedRevision, 'expectedRevision');
			return await serializeWrite(async () => {
				const response = await checked(await db(`${branchPath(name)}?author=cospace&message=Update+task+page&create=true`, 'PUT', {
					'@id': `Page/${page}`, '@type': 'Page', slug: page, title, body,
				}, expected));
				return Response.json({ revision: requireRevision(revisionOf(response)) });
			});
		}
		return Response.json({ error: 'Not found' }, { status: 404 });
	} catch (error) {
		if (error instanceof TaskError) return Response.json({ error: error.message }, { status: error.status });
		if (stale(error)) return Response.json({ error: 'Task branch revision has changed' }, { status: 409 });
		if (error instanceof DbError && error.code === 'api:UnresolvableAbsoluteDescriptor') {
			return Response.json({ error: 'Task branch not found' }, { status: 404 });
		}
		throw error;
	}
}
