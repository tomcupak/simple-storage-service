import { INestApplication } from '@nestjs/common'
import * as crypto from 'crypto'
import { Request as ExpressRequest, Response as ExpressResponse } from 'express'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { Client } from 'pg'

/* eslint-disable @typescript-eslint/no-require-imports */

const DB_NAME = 'core_test_ha_e2e'
const SECRET = 'e2e-replication-secret-at-least-32-chars!'
const ADMIN = { email: 'admin@storage.local', password: 'admin12345' }
const LEASE_TTL = 5

const pgConfig = {
	host: process.env.TEST_POSTGRES_HOST || process.env.POSTGRES_HOST || 'localhost',
	port: Number(process.env.TEST_POSTGRES_PORT || process.env.POSTGRES_PORT || 10400),
	user: process.env.TEST_POSTGRES_USER || process.env.POSTGRES_USER || 'postgres',
	password: process.env.TEST_POSTGRES_PASSWORD || process.env.POSTGRES_PASSWORD || 'postgres',
}

interface Node {
	id: string
	dataPath: string
	internalPort: number
	/** Changes with every start: the management API listens on an ephemeral port. */
	baseUrl: string
	app: INestApplication
	internal: INestApplication
	/** The classes of *this* node's module registry (see `startNode`). */
	follower: { stop: () => Promise<void> }
	handover: { beforeApplicationShutdown: () => Promise<void> }
}

/** Two replicated nodes in one Jest process, against one dedicated database.
 *
 *  The app config is a module-level object read from `process.env` when `app.config.ts` is first
 *  imported, and so are the storage, replication and database settings that `ConfigProvider`
 *  spreads into it. Two differently configured nodes therefore need two copies of that module
 *  graph: `startNode` sets the environment of one node, loads the whole graph inside
 *  `jest.isolateModules` (a private registry, so nothing is shared with the other node or with
 *  the test's own imports) and builds the apps exactly as `apps/api/src/main.ts` does. Once the
 *  graph has been loaded the environment is no longer consulted, so the next node may change it.
 *
 *  The second option, overriding config providers of one graph, does not work here: `config` is
 *  imported as a constant by the module decorators and by `ConfigProvider` itself. */
describe('replication, two nodes (e2e)', () => {
	jest.setTimeout(120_000)

	let admin: Client
	let db: Client
	const nodes = new Map<string, Node>()
	const dirs: string[] = []
	const ports = new Map<string, number>()
	const dataPaths = new Map<string, string>()
	const baseEnv = { ...process.env }

	const freePort = (): Promise<number> => new Promise((resolve, reject) => {
		const server = net.createServer()
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as net.AddressInfo
			server.close(() => resolve(port))
		})
	})

	const until = async <T>(what: string, probe: () => Promise<T | false | null | undefined>, timeoutMs = 30_000): Promise<T> => {
		const deadline = Date.now() + timeoutMs
		let last: unknown
		for (;;) {
			try {
				const value = await probe()
				if (value) return value
			} catch (err) {
				last = err
			}
			if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`)
			await new Promise((resolve) => setTimeout(resolve, 200))
		}
	}

	const startNode = async (id: string): Promise<Node> => {
		let dataPath = dataPaths.get(id)
		if (!dataPath) {
			dataPath = fs.mkdtempSync(path.join(os.tmpdir(), `ha-e2e-${id}-`))
			dirs.push(dataPath)
			dataPaths.set(id, dataPath)
		}
		let internalPort = ports.get(id)
		if (!internalPort) {
			internalPort = await freePort()
			ports.set(id, internalPort)
		}

		Object.assign(process.env, {
			POSTGRES_DB: DB_NAME,
			POSTGRES_HOST: pgConfig.host,
			POSTGRES_PORT: String(pgConfig.port),
			POSTGRES_USER: pgConfig.user,
			POSTGRES_PASSWORD: pgConfig.password,
			STORAGE_DATA_PATH: dataPath,
			STORAGE_ENCRYPTION: 'true',
			STORAGE_ENCRYPTION_KEY: 'e2e-master-key-at-least-32-chars!',
			CRYPTOGRAPHIC_PASSWORD: 'e2e-cryptographic-password-32-ch!',
			JWT_SECRET: 'e2e-jwt-secret',
			RATE_LIMIT_ENABLED: 'false',
			GC_ENABLED: 'false',
			MIGRATION_ENABLED: 'false',
			REPLICATION_ENABLED: 'true',
			STORAGE_NODE_ID: id,
			REPLICATION_INTERNAL_URL: `http://127.0.0.1:${internalPort}`,
			REPLICATION_PORT: String(internalPort),
			REPLICATION_SECRET: SECRET,
			REPLICATION_LEASE_TTL_SECONDS: String(LEASE_TTL),
			REPLICATION_PULL_INTERVAL_SECONDS: '1',
			REPLICATION_RECONCILE_INTERVAL_SECONDS: '4',
			REPLICATION_HANDOVER_TIMEOUT_SECONDS: '20',
			BOOTSTRAP_ADMIN_EMAIL: ADMIN.email,
			BOOTSTRAP_ADMIN_PASSWORD: ADMIN.password,
		})
		delete process.env.BOOTSTRAP_ACCESS_KEY_ID
		delete process.env.BOOTSTRAP_SECRET_ACCESS_KEY

		let loaded!: {
			NestFactory: typeof import('@nestjs/core').NestFactory
			Reflector: typeof import('@nestjs/core').Reflector
			VersioningType: typeof import('@nestjs/common').VersioningType
			ValidationPipe: typeof import('@nestjs/common').ValidationPipe
			json: typeof import('express').json
			urlencoded: typeof import('express').urlencoded
			AuthGuard: typeof import('@storage/domains/auth').AuthGuard
			RateLimitService: typeof import('@storage/domains/rate-limit').RateLimitService
			ReplicationFollowerService: typeof import('@storage/domains/replication').ReplicationFollowerService
			ReplicationHandoverService: typeof import('@storage/domains/replication').ReplicationHandoverService
			AppModule: typeof import('../app.module').AppModule
			ApiExceptionFilter: typeof import('../api.exception-filter').ApiExceptionFilter
			ApiRateLimitGuard: typeof import('../api.rate-limit.guard').ApiRateLimitGuard
			config: typeof import('../app.config').config
			ReplicationInternalModule: typeof import('./replication.internal.module').ReplicationInternalModule
		}
		jest.isolateModules(() => {
			loaded = {
				NestFactory: require('@nestjs/core').NestFactory,
				Reflector: require('@nestjs/core').Reflector,
				VersioningType: require('@nestjs/common').VersioningType,
				ValidationPipe: require('@nestjs/common').ValidationPipe,
				json: require('express').json,
				urlencoded: require('express').urlencoded,
				AuthGuard: require('@storage/domains/auth').AuthGuard,
				RateLimitService: require('@storage/domains/rate-limit').RateLimitService,
				ReplicationFollowerService: require('@storage/domains/replication').ReplicationFollowerService,
				ReplicationHandoverService: require('@storage/domains/replication').ReplicationHandoverService,
				AppModule: require('../app.module').AppModule,
				ApiExceptionFilter: require('../api.exception-filter').ApiExceptionFilter,
				ApiRateLimitGuard: require('../api.rate-limit.guard').ApiRateLimitGuard,
				config: require('../app.config').config,
				ReplicationInternalModule: require('./replication.internal.module').ReplicationInternalModule,
			}
		})
		const l = loaded
		expect(l.config.replication.nodeId).toBe(id)

		// What main.ts does, step by step.
		const app = await l.NestFactory.create(l.AppModule, { bodyParser: false, logger: false })
		const parseJson = l.json({ limit: l.config.body.maxBytes })
		const parseUrlencoded = l.urlencoded({ extended: true, limit: l.config.body.maxBytes })
		app.use((req: ExpressRequest, res: ExpressResponse, next: (err?: unknown) => void) => {
			if (l.config.body.rawPathPattern.test(req.path)) return next()
			parseJson(req, res, (err?: unknown) => (err ? next(err) : parseUrlencoded(req, res, next)))
		})
		app.enableVersioning({ type: l.VersioningType.URI })
		app.useGlobalPipes(new l.ValidationPipe({ transform: true, whitelist: true }))
		app.useGlobalFilters(new l.ApiExceptionFilter())
		app.useGlobalGuards(new l.AuthGuard(app), new l.ApiRateLimitGuard(app.get(l.RateLimitService), app.get(l.Reflector)))

		const internal = await l.NestFactory.create(l.ReplicationInternalModule.forRoot({
			storage: l.config.storage,
			replication: l.config.replication,
		}), { bodyParser: false, logger: false })
		await internal.listen(internalPort, '127.0.0.1')

		await app.listen(0, '127.0.0.1')
		const { port } = app.getHttpServer().address() as net.AddressInfo

		const node: Node = {
			id,
			dataPath,
			internalPort,
			baseUrl: `http://127.0.0.1:${port}`,
			app,
			internal,
			follower: app.get(l.ReplicationFollowerService),
			handover: app.get(l.ReplicationHandoverService),
		}
		nodes.set(id, node)
		return node
	}

	/** SIGTERM: Nest runs onModuleDestroy -> beforeApplicationShutdown (the handover) -> servers
	 *  close; main.ts closes the internal app from the public server's `close` event. */
	const stopGracefully = async (node: Node): Promise<void> => {
		nodes.delete(node.id)
		await node.app.close()
		await node.internal.close()
	}

	/** A crash cannot be a process kill in an in-process test, so the part that matters is
	 *  reproduced: the lease row is left exactly as it was (no drain, no release, no transfer)
	 *  while all timers stop and both listeners go away. The handover hook is replaced by a
	 *  no-op on this one instance, then the app is closed - `onModuleDestroy` clears the role
	 *  service's renewal timer and the follower loop, and the sockets close. After that nothing
	 *  of this node touches the database again, which is also what a dead process does. */
	const crash = async (node: Node): Promise<void> => {
		nodes.delete(node.id)
		node.handover.beforeApplicationShutdown = () => Promise.resolve()
		await node.app.close()
		await node.internal.close()
	}

	const request = async (node: Node, method: string, url: string, opts: { token?: string, body?: Buffer | object } = {}): Promise<Response> => {
		const headers: Record<string, string> = {}
		if (opts.token) headers.authorization = `Bearer ${opts.token}`
		let body: Buffer | string | undefined
		if (Buffer.isBuffer(opts.body)) {
			body = opts.body
			headers['content-type'] = 'application/octet-stream'
		} else if (opts.body) {
			body = JSON.stringify(opts.body)
			headers['content-type'] = 'application/json'
		}
		return fetch(`${node.baseUrl}${url}`, { method, headers, body: body as BodyInit | undefined })
	}

	const login = async (node: Node): Promise<string> => {
		const res = await request(node, 'POST', '/v1/auth/login', { body: ADMIN })
		expect(res.status).toBe(200)
		return ((await res.json()) as { accessToken: string }).accessToken
	}

	const upload = async (node: Node, token: string, bucket: string, key: string, payload: Buffer): Promise<void> => {
		const res = await request(node, 'PUT', `/v1/buckets/${bucket}/objects?key=${encodeURIComponent(key)}`, { token, body: payload })
		expect(res.status).toBe(200)
	}

	const download = (node: Node, token: string, bucket: string, key: string): Promise<Response> =>
		request(node, 'GET', `/v1/buckets/${bucket}/objects/download?key=${encodeURIComponent(key)}`, { token })

	const readiness = async (node: Node): Promise<{ status: number, role: string }> => {
		const res = await request(node, 'GET', '/_ready')
		return { status: res.status, role: ((await res.json()) as { role: string }).role }
	}

	/** `/_leader` is what tells the nodes apart: 200 on the leader, 503 on anything else. */
	const leadership = async (node: Node): Promise<{ status: number, role: string, draining: boolean }> => {
		const res = await request(node, 'GET', '/_leader')
		const body = (await res.json()) as { role: string, draining: boolean }
		return { status: res.status, role: body.role, draining: body.draining }
	}

	const lease = async (): Promise<{ holder: string, epoch: number }> => {
		const { rows } = await db.query('SELECT holder_node_id, epoch FROM storage_leader WHERE id = 1')
		return { holder: rows[0].holder_node_id, epoch: Number(rows[0].epoch) }
	}

	const storagePathOf = async (key: string): Promise<string> => {
		const { rows } = await db.query(
			'SELECT v.storage_path FROM object_version v JOIN object o ON o.guid = v.object_guid WHERE o.key = $1',
			[key],
		)
		return rows[0].storage_path
	}

	const blobOn = (node: Node, storagePath: string): string => path.join(node.dataPath, storagePath)

	const leaderOf = async (): Promise<Node> => {
		const { holder } = await lease()
		return until(`node ${holder} to become ready as leader`, async () => {
			const node = nodes.get(holder)
			if (!node) return false
			const probe = await leadership(node)
			return probe.status === 200 ? node : false
		})
	}

	const other = (node: Node): string => (node.id === 'node-a' ? 'node-b' : 'node-a')

	beforeAll(async () => {
		admin = new Client({ ...pgConfig, database: 'postgres' })
		await admin.connect()
		// The database is kept between runs and emptied instead: CREATE/DROP DATABASE force a
		// checkpoint, and on a slow dev disk that stalled the suites running after this one.
		const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB_NAME])
		if (exists.rowCount === 0) await admin.query(`CREATE DATABASE ${DB_NAME}`)
		db = new Client({ ...pgConfig, database: DB_NAME })
		await db.connect()

		// main.ts migrates between building the app and listening; here once, up front, so the
		// two nodes do not both depend on who gets there first.
		const { migrateDb } = require('@storage/database') as typeof import('@storage/database')
		const { Logger } = require('@nestjs/common') as typeof import('@nestjs/common')
		await migrateDb({
			dbCredentials: { ...pgConfig, database: DB_NAME, pool: 1, maxLifetimeSeconds: 60 },
			dbMigrationsPath: path.resolve(__dirname, '../../../../libs/database/src/core/migrations'),
			logger: new Logger('DB', { timestamp: false }),
		})
		const tables = await db.query('SELECT tablename FROM pg_tables WHERE schemaname = \'public\'')
		if (tables.rows.length > 0) {
			await db.query(`TRUNCATE ${tables.rows.map((row: { tablename: string }) => `"${row.tablename}"`).join(', ')} CASCADE`)
		}
	})

	afterAll(async () => {
		for (const node of [...nodes.values()]) {
			await crash(node).catch(() => undefined)
		}
		await db?.end().catch(() => undefined)
		await admin?.end().catch(() => undefined)
		for (const dir of dirs) await fs.promises.rm(dir, { recursive: true, force: true })
		for (const key of Object.keys(process.env)) if (!(key in baseEnv)) delete process.env[key]
		Object.assign(process.env, baseEnv)
	})

	it('replicates, hands over, survives a crash and reads through a peer', async () => {
		const bucket = `ha-e2e-${Date.now()}`
		const payloads = {
			one: crypto.randomBytes(1024 * 1024 + 123),
			two: crypto.randomBytes(2 * 1024 * 1024 + 7),
			three: crypto.randomBytes(300_000),
			four: crypto.randomBytes(1_500_000),
		}

		// 1. Both nodes start; exactly one leads. Started one after the other so the bootstrap
		//    admin is created once, but which of them wins is read from the database.
		await startNode('node-a')
		await startNode('node-b')
		const first = await leaderOf()
		const follower = nodes.get(other(first))
		expect(await leadership(follower)).toEqual({ status: 503, role: 'follower', draining: false })
		expect(await leadership(first)).toEqual({ status: 200, role: 'leader', draining: false })
		// Readiness is about health, not the role: a follower is Ready too.
		expect(await readiness(follower)).toEqual({ status: 200, role: 'follower' })
		expect(await readiness(first)).toEqual({ status: 200, role: 'leader' })
		const epoch0 = (await lease()).epoch

		// 2. Writes through the leader's management API.
		const token = await login(first)
		const created = await request(first, 'POST', '/v1/buckets', { token, body: { name: bucket } })
		expect(created.status).toBeLessThan(300)
		await upload(first, token, bucket, 'one.bin', payloads.one)
		await upload(first, token, bucket, 'two.bin', payloads.two)

		// 3. The follower pulls both blobs; the files are ciphertext, compared raw.
		const pathOne = await storagePathOf('one.bin')
		const pathTwo = await storagePathOf('two.bin')
		await until('the follower to hold both blobs', async () => {
			const { rows } = await db.query('SELECT missing_blobs FROM storage_node WHERE id = $1', [follower.id])
			return rows[0]?.missing_blobs === 0
				&& fs.existsSync(blobOn(follower, pathOne)) && fs.existsSync(blobOn(follower, pathTwo))
		})
		for (const p of [pathOne, pathTwo]) {
			expect(fs.readFileSync(blobOn(follower, p)).equals(fs.readFileSync(blobOn(first, p)))).toBe(true)
		}

		// 4. A write sent to the follower is refused as retryable.
		const followerToken = await login(follower)
		const refused = await request(follower, 'PUT', `/v1/buckets/${bucket}/objects?key=refused.bin`, { token: followerToken, body: Buffer.from('nope') })
		expect(refused.status).toBe(503)
		expect(await refused.json()).toEqual(expect.objectContaining({ code: 'service_unavailable' }))

		// 5. Planned handover: the third object is written right before SIGTERM, so the follower
		//    can only have it if it was pulled during the drain.
		await upload(first, token, bucket, 'three.bin', payloads.three)
		const pathThree = await storagePathOf('three.bin')
		const oldLeader = first
		await stopGracefully(oldLeader)

		expect(await lease()).toEqual({ holder: follower.id, epoch: epoch0 + 1 })
		expect(fs.readFileSync(blobOn(follower, pathThree)).equals(fs.readFileSync(blobOn(oldLeader, pathThree)))).toBe(true)
		let leader = await leaderOf()
		expect(leader.id).toBe(follower.id)
		const token2 = await login(leader)
		for (const [key, payload] of [['one.bin', payloads.one], ['two.bin', payloads.two], ['three.bin', payloads.three]] as const) {
			const res = await download(leader, token2, bucket, key)
			expect(res.status).toBe(200)
			expect(Buffer.from(await res.arrayBuffer()).equals(payload)).toBe(true)
		}

		// 6. The old leader comes back as a follower. Its pull loop is stopped for this step so the
		//    fourth object, written to the current leader, deterministically exists only there.
		const restarted = await startNode(oldLeader.id)
		await until('the restarted node to report follower', async () => (await leadership(restarted)).role === 'follower')
		expect((await readiness(restarted)).status).toBe(200)
		await restarted.follower.stop()
		const token3 = await login(leader)
		await upload(leader, token3, bucket, 'four.bin', payloads.four)
		const pathFour = await storagePathOf('four.bin')
		expect(fs.existsSync(blobOn(restarted, pathFour))).toBe(false)

		const crashed = leader
		const epoch1 = (await lease()).epoch
		await crash(crashed)
		leader = await until('the survivor to take the expired lease', async () => {
			const probe = await leadership(restarted)
			return probe.status === 200 && probe.role === 'leader' ? restarted : false
		}, 30_000)
		expect((await lease()).holder).toBe(restarted.id)
		expect((await lease()).epoch).toBe(epoch1 + 1)

		const token4 = await login(leader)
		const gone = await download(leader, token4, bucket, 'four.bin')
		expect(gone.status).toBe(503)
		expect(await gone.json()).toEqual(expect.objectContaining({ code: 'service_unavailable' }))
		const still = await download(leader, token4, bucket, 'one.bin')
		expect(still.status).toBe(200)
		expect(Buffer.from(await still.arrayBuffer()).equals(payloads.one)).toBe(true)

		// 7. The crashed node returns (as follower); its blob is read through the peer.
		const back = await startNode(crashed.id)
		expect(await leadership(back)).toEqual({ status: 503, role: 'follower', draining: false })
		const viaPeer = await until('read-through of the fourth object', async () => {
			const res = await download(leader, token4, bucket, 'four.bin')
			return res.status === 200 ? res : false
		}, 15_000)
		expect(Buffer.from(await viaPeer.arrayBuffer()).equals(payloads.four)).toBe(true)
	})
})
