import { authorization, checked, client, databases, db, listDatabases, serviceUser, spaceOrg, waitForTerminus } from './terminus';

const adminPassword = Bun.env.TERMINUS_ADMIN_PASSWORD;
if (!adminPassword || adminPassword === Bun.env.TERMINUS_PASSWORD) throw new Error('Bootstrap needs a separate TERMINUS_ADMIN_PASSWORD');
const admin = client(authorization('admin', adminPassword));
const systemPrefix = 'terminusdb://system/data/';
const shortId = (id: string) => id.replace(/^terminusdb:\/\/system\/data\//, '');
const instance = ['instance_read_access', 'instance_write_access'];
const specs = {
	knowledge: {
		label: 'Space knowledge', type: 'Page', role: 'cospace-kb-knowledge',
		actions: [...instance, 'commit_read_access', 'commit_write_access'],
		schema: await Bun.file(new URL('./schema.json', import.meta.url)).json(),
	},
	knowledge_tasks: {
		label: 'Space task workflow state', type: 'TaskRecord', role: 'cospace-kb-task-records', actions: instance,
		schema: [{ '@id': 'TaskRecord', '@type': 'Class', '@key': { '@type': 'Lexical', '@fields': ['taskId'] },
			taskId: 'xsd:string', version: 'xsd:integer', payload: 'xsd:string' }],
	},
};
type Role = { '@id': string; action: string[] };
type User = { '@id': string; capability?: { scope: { '@id': string }; role: Role[] }[] };

async function lookup<T>(path: string): Promise<T | undefined> {
	const res = await admin(path);
	if (res.status === 404) { await res.body?.cancel(); return; }
	return await (await checked(res)).json() as T;
}

await waitForTerminus(admin);
const before = await listDatabases(admin);
const hasKb = (org: string) => before.some(({ path }) => databases.some(name => path === `${org}/${name}`));
// Select the pair together, including knowledge_tasks when tasks are disabled.
// Never clone, rename, delete, or choose between two competing layouts.
const legacy = hasKb('admin');
if (legacy && hasKb(spaceOrg)) throw new Error('Both legacy and space KB databases exist; resolve the layout before bootstrap');
const org = legacy ? 'admin' : spaceOrg;
if (!await lookup(`/api/organizations/${org}`)) await checked(await admin(`/api/organizations/${org}`, 'POST', {}));

for (const name of databases) {
	const { label, type, schema, role, actions } = specs[name];
	const path = `${org}/${name}`;
	if (!before.some(database => database.path === path)) {
		await checked(await admin(`/api/db/${path}`, 'POST', { label, schema: true, public: false }));
	}
	const schemaPath = `/api/document/${path}?graph_type=schema`;
	const schemaDocs = await (await checked(await admin(`${schemaPath}&as_list=true`))).json();
	if (!Array.isArray(schemaDocs)) throw new Error(`Unexpected schema response for ${path}`);
	if (!schemaDocs.some(doc => doc['@id'] === type)) {
		await checked(await admin(`${schemaPath}&author=cospace&message=Initialize+schema`, 'POST', schema));
	}
	const current = await lookup<Role>(`/api/roles/${role}`);
	if (!current) await checked(await admin('/api/roles', 'POST', { name: role, action: actions }));
	else if (shortId(current['@id']) !== `Role/${role}` || !Array.isArray(current.action) ||
		JSON.stringify([...current.action].sort()) !== JSON.stringify([...actions].sort())) {
		throw new Error(`Unexpected actions or ID for reserved role ${role}`);
	}
}

const userPath = `/api/users/${serviceUser}?capability=true`;
if (!await lookup<User>(userPath)) {
	await checked(await admin('/api/users', 'POST', { name: serviceUser, password: Bun.env.TERMINUS_PASSWORD }));
}
// Don't overwrite a pre-existing account or grant access to one we cannot authenticate as.
const identity = await (await checked(await db('/api/info'))).json();
if (identity?.['api:info']?.authority !== `${systemPrefix}User/${serviceUser}`) throw new Error('Unexpected KB service identity');

const available = await listDatabases(admin);
const grants = databases.map(name => {
	const path = `${org}/${name}`;
	const database = available.find(database => database.path === path && database.state === 'finalized');
	if (!database) throw new Error(`Database ${path} is not finalized`);
	return { path, id: shortId(database['@id']), role: specs[name].role };
});

async function verifiedScopes() {
	const user = await lookup<User>(userPath);
	if (!user || shortId(user['@id']) !== `User/${serviceUser}`) throw new Error('Unexpected KB service user');
	const seen = new Set<string>();
	for (const cap of user.capability ?? []) {
		const id = shortId(cap.scope['@id']);
		const grant = grants.find(item => item.id === id);
		if (!grant || seen.has(id) || cap.role.length !== 1 || shortId(cap.role[0]!['@id']) !== `Role/${grant.role}`) {
			throw new Error('Unexpected capability on the reserved KB service account');
		}
		seen.add(id);
	}
	return seen;
}

const existing = await verifiedScopes();
for (const grant of grants) if (!existing.has(grant.id)) {
	await checked(await admin('/api/capabilities', 'POST', {
		operation: 'grant', scope_type: 'database', scope: grant.path, user: serviceUser, roles: [grant.role],
	}));
}
if ((await verifiedScopes()).size !== grants.length) throw new Error('KB database grants were not installed');
console.log(`KB bootstrap complete (${org})`);
