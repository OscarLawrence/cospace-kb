import { expect, test } from 'bun:test';

const image = 'terminusdb/terminusdb-server@sha256:185b24a83c4ff2ccb0a2e8eae9da953ff88d22ad79bf9d19942dd758d87612fd';
const password = 'workflow-integration-db';
const servicePassword = 'workflow-integration-service';
const token = 'workflow-integration-token';
const spaceOrg = 'space-integration';
const docker = (...args: string[]) => {
	const result = Bun.spawnSync(['docker', ...args]);
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return result.stdout.toString().trim();
};

async function waitFor(url: string) {
	for (let attempt = 0; attempt < 150; attempt++) {
		if (await fetch(url, { signal: AbortSignal.timeout(500) }).then(r => r.ok, () => false)) return;
		await Bun.sleep(200);
	}
	throw new Error(`Not ready: ${url}`);
}

for (const org of [spaceOrg, 'admin']) test.skipIf(Bun.env.KB_TEST_DOCKER !== '1')(`Genesis tasks and DB access boundary on pinned TerminusDB (${org})`, async () => {
	const documents = `/api/document/${org}/knowledge`;
	const container = docker('run', '-d', '-e', `TERMINUSDB_ADMIN_PASS=${password}`, '-p', '127.0.0.1::6363', image);
	const address = () => `http://${docker('port', container, '6363/tcp')}`;
	let upstream = address();
	let beforeLand: (() => Promise<void>) | undefined;
	let afterDiffSnapshot: (() => Promise<void>) | undefined;
	let dropLandResponse = false;
	// Pause the merge after validation, just before its repository CAS, to move a ref out of band.
	const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
		// Reject any accidental use of the bootstrap identity by the KB process.
		expect(request.headers.get('authorization')).toBe(`Basic ${btoa(`cospace-kb:${servicePassword}`)}`);
		const url = new URL(request.url);
		if (request.method === 'PUT' && url.searchParams.get('message') === 'Land reviewed task') {
			const hook = beforeLand;
			beforeLand = undefined;
			await hook?.();
			if (dropLandResponse) {
				dropLandResponse = false;
				const committed = await fetch(new Request(new URL(url.pathname + url.search, upstream), request));
				expect(committed.status).toBe(200);
				await committed.arrayBuffer();
				return new Response(null, { status: 502 });
			}
		}
		const response = await fetch(new Request(new URL(url.pathname + url.search, upstream), request));
		if (afterDiffSnapshot && request.method === 'GET' && url.pathname.startsWith(`${documents}/local/branch/task-`) &&
			url.searchParams.get('type') === 'Page') {
			const hook = afterDiffSnapshot;
			afterDiffSnapshot = undefined;
			expect(response.status).toBe(200);
			await response.clone().arrayBuffer();
			await hook();
		}
		return response;
	} });
	const listen = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
	const port = listen.port!;
	listen.stop(true);
	const kbUrl = `http://127.0.0.1:${port}`;
	const env = { ...Bun.env, KB_PORT: String(port), TERMINUS_URL: proxy.url.href, TERMINUS_SPACE_ORG: spaceOrg,
		TERMINUS_PASSWORD: servicePassword, TERMINUS_ADMIN_PASSWORD: undefined, KB_TASK_TOKEN: token };
	const provision = async () => {
		const bootstrap = Bun.spawn([process.execPath, 'bootstrap.ts'], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'pipe',
			env: { ...env, TERMINUS_URL: upstream, TERMINUS_ADMIN_PASSWORD: password } });
		const [code, stdout, stderr] = await Promise.all([bootstrap.exited, new Response(bootstrap.stdout).text(), new Response(bootstrap.stderr).text()]);
		return { code, output: stdout + stderr };
	};
	const start = (taskToken: string) => Bun.spawn([process.execPath, 'server.ts'], {
		cwd: import.meta.dir, env: { ...env, KB_TASK_TOKEN: taskToken }, stdout: 'inherit', stderr: 'inherit',
	});
	let child: ReturnType<typeof start> | undefined;
	const stop = async () => { child?.kill(); await child?.exited; child = undefined; };
	const call = (path: string, method = 'GET', body?: unknown, auth = true) => fetch(kbUrl + path, {
		method, headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const request = async (path: string, method = 'GET', body?: unknown, status = 200) => {
		const res = await call(path, method, body);
		const data = await res.json();
		expect({ status: res.status, error: res.ok ? undefined : data.error }).toEqual({
			status, error: status >= 400 ? expect.any(String) : undefined,
		});
		return data;
	};
	const path = (id: string) => `/tasks/${id}`;
	const put = (id: string, slug: string, expectedRevision: string, title: string) =>
		call(`${path(id)}/pages/${slug}`, 'PUT', { expectedRevision, title, body: `# ${title}` });
	const receipt = (id: string, base: string, candidate: string) => `${path(id)}/merge?${new URLSearchParams({ base, candidate })}`;
	const diff = (id: string, base: string, candidate: string) => `${path(id)}/diff?${new URLSearchParams({ base, candidate })}`;
	const dbAuth = { Authorization: `Basic ${btoa(`admin:${password}`)}`, 'content-type': 'application/json' };
	const fixture = async (path: string, method = 'GET', body?: unknown, scoped = false, status = 200) => {
		const response = await fetch(upstream + path, { method, headers: scoped ? { ...dbAuth,
			Authorization: `Basic ${btoa(`cospace-kb:${servicePassword}`)}` } : dbAuth,
		body: body === undefined ? undefined : JSON.stringify(body) });
		const text = await response.text();
		expect({ status: response.status, error: response.status !== status && text }).toEqual({ status, error: false });
		return { data: text ? JSON.parse(text) : null, revision: response.headers.get('terminusdb-data-version') };
	};
	const outOfBandWrite = (branch: string, slug: string, title: string) => fetch(
		upstream + `${documents}/local/branch/${branch}?create=true&author=test&message=Race`, {
			method: 'PUT', headers: dbAuth,
			body: JSON.stringify({ '@id': `Page/${slug}`, '@type': 'Page', slug, title, body: `# ${title}` }),
		});

	try {
		await waitFor(upstream + '/api/ok');
		const schema = await Bun.file(new URL('./schema.json', import.meta.url)).json();
		const commit = '?author=fixture&message=Fixture';
		const page = (slug: string) => ({ '@type': 'Page', slug, title: slug, body: `# ${slug}` });
		const seedDb = async (path: string) => {
			await fixture(`/api/db/${path}`, 'POST', { label: 'Fixture' });
			await fixture(`/api/document/${path}${commit}&graph_type=schema`, 'POST', schema);
		};
		const legacyId = crypto.randomUUID();
		const legacyTask = { id: legacyId, version: 3, phase: 'pre-existing' };
		let legacyRevision: string | null = null;
		if (org === 'admin') {
			await seedDb('admin/knowledge');
			legacyRevision = (await fixture(documents + commit, 'POST', page('home'))).revision;
			await fixture(`/api/branch/admin/knowledge/local/branch/task-${legacyId}`, 'POST', { origin: 'admin/knowledge/local/branch/main' });
			await fixture('/api/db/admin/knowledge_tasks', 'POST', { label: 'Existing task records' });
			const state = '/api/document/admin/knowledge_tasks';
			await fixture(state + commit + '&graph_type=schema', 'POST', { '@id': 'TaskRecord', '@type': 'Class',
				'@key': { '@type': 'Lexical', '@fields': ['taskId'] }, taskId: 'xsd:string', version: 'xsd:integer', payload: 'xsd:string' });
			await fixture(state + commit, 'POST', { '@type': 'TaskRecord', taskId: legacyId, version: 3, payload: JSON.stringify(legacyTask) });
		}
		expect(await provision()).toEqual({ code: 0, output: expect.stringContaining(`(${org})`) });
		const foreignOrg = 'space-foreign';
		await fixture(`/api/organizations/${foreignOrg}`, 'POST', {});
		for (const target of [`${foreignOrg}/knowledge`, `${org}/unrelated`]) {
			await seedDb(target);
			const foreign = `/api/document/${target}`;
			await fixture(foreign + commit, 'POST', page('private-control'));
			const readPath = `${foreign}?id=Page/private-control&as_list=true`;
			expect((await fixture(readPath)).data).toEqual([expect.objectContaining({ title: 'private-control' })]);
			await fixture(readPath, 'GET', undefined, true, 403);
			const writePath = `${foreign}${commit}&create=true`;
			const update = { ...page('private-control'), title: 'updated' };
			await fixture(writePath, 'PUT', update, true, 403);
			expect((await fixture(readPath)).data[0].title).toBe('private-control');
			await fixture(writePath, 'PUT', update); // Same request succeeds with admin credentials.
		}
		await fixture(`/api/db/${org}/runtime-created`, 'POST', { label: 'Forbidden' }, true, 403);
		await fixture(`/api/db/${org}/knowledge`, 'DELETE', undefined, true, 403);
		await fixture('/api/users', 'GET', undefined, true, 403);
		await fixture(documents + commit + '&graph_type=schema', 'PUT', { ...schema.at(-1), '@documentation': { '@comment': 'No runtime schema writes' } }, true, 403);
		await fixture(`/api/document/${org}/knowledge_tasks/local/_commits?as_list=true`, 'GET', undefined, true, 403);
		child = start('');
		await waitFor(kbUrl + '/health');
		expect((await call('/tasks/base')).status).toBe(503);
		expect((await call('/pages/home', 'GET', undefined, false)).status).toBe(200);
		await stop();
		child = start(token);
		await waitFor(kbUrl + '/health');
		if (legacyRevision) {
			expect(await request('/pages/home')).toMatchObject({ page: { title: 'home' }, revision: legacyRevision });
			expect(await request(`${path(legacyId)}/branch`)).toEqual({ revision: legacyRevision });
			expect(await request(path(legacyId))).toEqual({ task: legacyTask });
			const dbs = (await fixture('/api/db?verbose=true')).data;
			expect(dbs.some((db: { path: string }) => db.path.startsWith(`${spaceOrg}/`))).toBe(false);
		}
		const id = crypto.randomUUID();
		const other = crypto.randomUUID();
		for (const [route, method] of [['/tasks', 'GET'], ['/tasks/base', 'GET'], [path(id), 'PUT'], [`${path(id)}/merge`, 'POST']]) {
			expect((await call(route!, method, undefined, false)).status).toBe(401);
		}
		await request('/tasks/not-a-uuid', 'GET', undefined, 400);
		for (const suffix of ['', '/branch', '/pages/home', '/search']) await request(path(id) + suffix, 'GET', undefined, 404);
		const { revision: base } = await request('/tasks/base');
		expect(base).toBe((await request('/pages/home')).revision);
		for (const taskId of [id, other]) {
			expect(await request(`${path(taskId)}/branch`, 'PUT', { base })).toEqual({ revision: base });
		}
		const task = { id, version: 1, checkpoint: { messages: ['a', 'b'], ready: false } };
		expect(await request(path(id), 'PUT', { task, expectedVersion: null })).toEqual({ task });
		const updates = await Promise.all(['one', 'two'].map(phase => call(path(id), 'PUT', { task: { ...task, version: 2, phase }, expectedVersion: 1 })));
		expect(updates.map(r => r.status).sort()).toEqual([200, 409]);
		const saved = await updates.find(r => r.ok)!.json();
		const { tasks: records } = await request('/tasks');
		expect(records).toEqual(expect.arrayContaining(legacyRevision ? [saved.task, legacyTask] : [saved.task]));
		expect(records).toHaveLength(legacyRevision ? 2 : 1);
		expect(await request('/tasks/base')).toEqual({ revision: base });
		const writes = await Promise.all(['First review draft', 'Second review draft'].map(title => put(id, 'review', base, title)));
		expect(writes.map(r => r.status).sort()).toEqual([200, 409]);
		const { revision: draft } = await writes.find(r => r.ok)!.json();
		expect(await request(`${path(id)}/branch`, 'PUT', { base })).toEqual({ revision: draft });
		await request(`${path(id)}/branch`, 'PUT', { base: draft }, 409);
		expect((await request(`${path(id)}/search?q=review+draft`)).matches).toHaveLength(1);
		expect(await request(`${path(other)}/search?q=review+draft`)).toEqual({ matches: [], revision: base, scanLimited: false });
		await request('/pages/review', 'GET', undefined, 404);
		await request(receipt(id, base, draft), 'GET', undefined, 404);
		let candidate: string;
		beforeLand = async () => {
			const updated = await outOfBandWrite(`task-${id}`, 'review', 'Final review');
			expect(updated.status).toBe(200);
			candidate = updated.headers.get('terminusdb-data-version')!;
		};
		await request(`${path(id)}/merge`, 'POST', { base, candidate: draft }, 409);
		await request(receipt(id, base, draft), 'GET', undefined, 404);
		await request('/pages/review', 'GET', undefined, 404);
		dropLandResponse = true;
		await request(`${path(id)}/merge`, 'POST', { base, candidate: candidate! }, 502);
		expect(await request(receipt(id, base, candidate!))).toEqual({ revision: candidate! });
		expect(await request('/tasks/base')).toEqual({ revision: candidate! });
		expect(await request('/pages/review')).toMatchObject({ page: { title: 'Final review' }, revision: candidate! });
		await request(`${path(other)}/merge`, 'POST', { base, candidate: base }, 409);
		await request(receipt(other, base, candidate!), 'GET', undefined, 404);

		const third = crypto.randomUUID();
		await request(`${path(third)}/branch`, 'PUT', { base: candidate! });
		const { revision: thirdCandidate } = await (await put(third, 'third-page', candidate!, 'Third task')).json();
		beforeLand = async () => {
			expect((await outOfBandWrite('main', 'direct', 'Out-of-band edit')).status).toBe(200);
		};
		await request(`${path(third)}/merge`, 'POST', { base: candidate!, candidate: thirdCandidate }, 409);
		await request('/pages/third-page', 'GET', undefined, 404);
		expect((await request('/pages/direct')).page.title).toBe('Out-of-band edit');
		const operator = Bun.spawn([process.execPath, 'server.ts', 'put', 'operator', 'Operator edit'], {
			cwd: import.meta.dir, env, stdin: new Blob(['# Operator edit']), stderr: 'inherit',
		});
		expect(await operator.exited).toBe(0);
		expect((await request('/pages/operator')).page.title).toBe('Operator edit');
		await stop();
		docker('restart', container);
		upstream = address();
		await waitFor(upstream + '/api/ok');
		expect(await provision()).toEqual({ code: 0, output: expect.stringContaining(`(${org})`) });
		child = start(token);
		await waitFor(kbUrl + '/health');
		expect(await request(path(id))).toEqual(saved);
		expect(await request(`${path(third)}/branch`)).toEqual({ revision: thirdCandidate });
		expect(await request(receipt(id, base, candidate!))).toEqual({ revision: candidate! });
		expect(await request(`${path(id)}/merge`, 'POST', { base, candidate: candidate! })).toEqual({ revision: candidate! });
		expect((await request('/tasks/base')).revision).not.toBe(candidate!);
		await request(receipt(third, candidate!, thirdCandidate), 'GET', undefined, 404);

		const diffId = crypto.randomUUID();
		const { revision: diffBase } = await request('/tasks/base');
		const noOpDiff = diff(diffId, diffBase, diffBase);
		expect((await call(noOpDiff, 'GET', undefined, false)).status).toBe(401);
		await request(noOpDiff, 'GET', undefined, 404);
		await request(`${path(diffId)}/branch`, 'PUT', { base: diffBase });
		await request(`${path(diffId)}/diff?base=${diffBase}`, 'GET', undefined, 400);
		await request(noOpDiff, 'POST', undefined, 405);
		expect(await request(noOpDiff)).toEqual({ changes: [] });
		const { page: { slug, title, body } } = await request('/pages/home');
		const edited = { slug, title, body: `${body}\n\n> Review: 雪\n` };
		const { revision: editHead } = await request(`${path(diffId)}/pages/home`, 'PUT', {
			title, body: edited.body, expectedRevision: diffBase,
		});
		const added = await put(diffId, 'added', editHead, 'Added page');
		expect(added.status).toBe(200);
		const diffBranch = `${upstream}${documents}/local/branch/task-${diffId}`;
		const removed = await fetch(`${diffBranch}?id=Page%2Fdirect&author=test&message=Delete`, { method: 'DELETE', headers: dbAuth });
		expect(removed.status).toBe(204);
		const { revision: diffHead } = await request(`${path(diffId)}/branch`);
		const diffUrl = diff(diffId, diffBase, diffHead);
		expect(await request(diffUrl)).toEqual({ changes: [
			{ slug: 'added', before: null, after: { slug: 'added', title: 'Added page', body: '# Added page' } },
			{ slug: 'direct', before: { slug: 'direct', title: 'Out-of-band edit', body: '# Out-of-band edit' }, after: null },
			{ slug: 'home', before: { slug, title, body }, after: edited },
		] });
		await request(diff(diffId, diffHead, diffHead), 'GET', undefined, 409);
		afterDiffSnapshot = async () => {
			expect((await outOfBandWrite(`task-${diffId}`, 'home', 'New draft')).status).toBe(200);
		};
		await request(diffUrl, 'GET', undefined, 409); // Candidate moved after its exact-version scan.
		await request(diffUrl, 'GET', undefined, 409); // Already stale on entry.
		const { revision: newHead } = await request(`${path(diffId)}/branch`);
		afterDiffSnapshot = async () => {
			expect((await outOfBandWrite('main', 'home', 'New main')).status).toBe(200);
		};
		await request(diff(diffId, diffBase, newHead), 'GET', undefined, 409); // Main moved after both scans.
		await request(diff(diffId, diffBase, newHead), 'GET', undefined, 409);

		const limitId = crypto.randomUUID();
		const { revision: limitBase } = await request('/tasks/base');
		await request(`${path(limitId)}/branch`, 'PUT', { base: limitBase });
		const insertPages = async (taskId: string, count: number, prefix: string, body: string) => {
			const response = await fetch(`${upstream}${documents}/local/branch/task-${taskId}?author=test&message=Seed`, {
				method: 'POST', headers: dbAuth, body: JSON.stringify(Array.from({ length: count }, (_, i) => ({
					'@type': 'Page', slug: `${prefix}-${i}`, title: 'Limit fixture', body,
				}))),
			});
			expect(response.status).toBe(200);
			const { revision } = await request(`${path(taskId)}/branch`);
			return revision;
		};
		const largeBody = '雪'.repeat(64 * 1024);
		const large = await insertPages(limitId, 6, 'large', largeBody); // Over 1 MiB in UTF-8, but not in characters.
		expect(await request(diff(limitId, limitBase, large), 'GET', undefined, 413)).toEqual({ error: 'Page diff exceeds 1 MiB' });
		const many = await insertPages(limitId, 501, 'small', 'Small body');
		expect(await request(diff(limitId, limitBase, many), 'GET', undefined, 413)).toEqual({ error: 'Page snapshot exceeds 500 pages' });
		const byteLimitId = crypto.randomUUID();
		await request(`${path(byteLimitId)}/branch`, 'PUT', { base: limitBase });
		await insertPages(byteLimitId, 22, 'batch-one', largeBody);
		const oversized = await insertPages(byteLimitId, 22, 'batch-two', largeBody);
		expect(await request(diff(byteLimitId, limitBase, oversized), 'GET', undefined, 413)).toEqual({ error: 'Page snapshot exceeds 8 MiB' });
		if (org === 'admin') {
			await stop();
			await fixture(`/api/organizations/${spaceOrg}`, 'POST', {});
			await fixture(`/api/db/${spaceOrg}/knowledge_tasks`, 'POST', { label: 'Ambiguous fixture' });
			expect(await provision()).toEqual({ code: 1, output: expect.stringContaining('Both legacy and space KB databases exist') });
		}
	} finally {
		await stop();
		proxy.stop(true);
		docker('rm', '-fv', container);
	}
}, 90_000);
