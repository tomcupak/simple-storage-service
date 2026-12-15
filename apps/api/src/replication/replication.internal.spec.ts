import { INestApplication } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { coreSchema, DbProvider } from '@storage/database'
import { TestDatabase, TestSeed } from '@storage/database/testing'
import { ReplicationAuthService, ReplicationFollowerService, ReplicationPeerFetchService, ReplicationRoleService, ReplicationTransferService, ReplicationTypes } from '@storage/domains/replication'
import { StorageService } from '@storage/domains/storage'
import * as crypto from 'crypto'
import { eq } from 'drizzle-orm'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Readable } from 'stream'

import { ReplicationInternalModule } from './replication.internal.module'

const SECRET = 's'.repeat(32)
const MASTER_KEY = 'test-master-key-at-least-32-chars'

/** Two nodes in one process: A has the blobs and serves them through the real internal app on
 *  an ephemeral port, B is a follower over its own directory and the shared test database. */
describe('replication transfer', () => {
	// Real HTTP transfers between two Nest apps plus DB rounds: the default 5 s is too tight
	// when the whole suite runs in band.
	jest.setTimeout(30_000)

	let testDb: TestDatabase
	let app: INestApplication
	let baseUrl: string
	let dirA: string
	let dirB: string
	let storageA: StorageService
	let storageB: StorageService
	const auth = new ReplicationAuthService(SECRET)

	const config = (nodeId: string): ReplicationTypes.Config => ({
		...ReplicationTypes.DISABLED_CONFIG, enabled: true, nodeId, internalUrl: `http://${nodeId}`, secret: SECRET, pullIntervalSeconds: 1,
	})
	const provider = () => ({ core: testDb.db }) as unknown as DbProvider
	const storageConfig = (dataPath: string) => ({ dataPath, encryption: { enabled: true, masterKey: MASTER_KEY } })

	const signedFetch = (urlPath: string, method = 'GET') =>
		fetch(`${baseUrl}${urlPath}`, { method, headers: auth.sign({ method, path: urlPath }) })

	const writeOnA = async (payload: Buffer) => storageA.write(Readable.from([payload]))

	const makeFollower = () => {
		const transfer = new ReplicationTransferService(auth, storageB, 500)
		const role = { role: ReplicationTypes.Role.follower, onRoleChange: () => () => undefined } as unknown as ReplicationRoleService
		return new ReplicationFollowerService(config('node-b'), provider(), role, storageB, transfer)
	}

	beforeAll(async () => {
		testDb = await TestDatabase.connect()
		dirA = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'repl-a-'))
		dirB = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'repl-b-'))
		storageA = new StorageService(storageConfig(dirA))
		storageB = new StorageService(storageConfig(dirB))

		app = await NestFactory.create(
			ReplicationInternalModule.forRoot({ storage: storageConfig(dirA), replication: config('node-a') }),
			{ bodyParser: false, logger: false },
		)
		await app.listen(0, '127.0.0.1')
		baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1')
	})

	afterAll(async () => {
		await app.close()
		await testDb.close()
		await fs.promises.rm(dirA, { recursive: true, force: true })
		await fs.promises.rm(dirB, { recursive: true, force: true })
	})

	beforeEach(async () => {
		await testDb.truncate()
		await fs.promises.rm(dirB, { recursive: true, force: true })
		await fs.promises.mkdir(dirB, { recursive: true })
	})

	describe('internal endpoint', () => {
		it('answers an unsigned request with 401', async () => {
			const written = await writeOnA(crypto.randomBytes(100))

			const res = await fetch(`${baseUrl}/internal/blobs/${written.storagePath}`)

			expect(res.status).toBe(401)
		})

		it('answers a wrongly signed request with 401', async () => {
			const written = await writeOnA(crypto.randomBytes(100))
			const urlPath = `/internal/blobs/${written.storagePath}`
			const headers = new ReplicationAuthService('x'.repeat(32)).sign({ method: 'GET', path: urlPath })

			const res = await fetch(`${baseUrl}${urlPath}`, { headers })

			expect(res.status).toBe(401)
		})

		it('streams the stored ciphertext byte for byte', async () => {
			const payload = crypto.randomBytes(70_000)
			const written = await writeOnA(payload)

			const res = await signedFetch(`/internal/blobs/${written.storagePath}`)
			const body = Buffer.from(await res.arrayBuffer())

			expect(res.status).toBe(200)
			expect(res.headers.get('content-type')).toBe('application/octet-stream')
			expect(res.headers.get('content-length')).toBe(String(payload.length))
			expect(body).toEqual(await fs.promises.readFile(path.join(dirA, written.storagePath)))
			expect(body.equals(payload)).toBe(false)
		})

		it('answers HEAD with the length and no body', async () => {
			const written = await writeOnA(crypto.randomBytes(321))

			const res = await signedFetch(`/internal/blobs/${written.storagePath}`, 'HEAD')

			expect(res.status).toBe(200)
			expect(res.headers.get('content-length')).toBe('321')
			expect((await res.arrayBuffer()).byteLength).toBe(0)
		})

		it('answers 404 for a missing blob and 400 for a malformed path', async () => {
			const guid = crypto.randomUUID()

			expect((await signedFetch(`/internal/blobs/${guid.slice(0, 2)}/${guid.slice(2, 4)}/${guid}`)).status).toBe(404)
			expect((await signedFetch('/internal/blobs/aa/bb/not-a-uuid')).status).toBe(400)
			expect((await signedFetch('/internal/blobs/AA/BB/x')).status).toBe(400)
		})
	})

	describe('DB', () => {
		const seed = () => new TestSeed(testDb.db)

		async function arrange(overrides: { storagePath: string, size: number }[]) {
			const s = seed()
			await s.storageNode({ id: 'node-a', internalUrl: baseUrl })
			await s.storageNode({ id: 'node-b' })
			await s.storageLeader({ holderNodeId: 'node-a' })
			const bucket = await s.bucket()
			for (const [index, blob] of overrides.entries()) {
				await s.object({ bucketGuid: bucket.guid, key: `k${index}`, storagePath: blob.storagePath, size: blob.size })
			}
		}

		const nodeRow = async () => (await testDb.db.select().from(coreSchema.storageNode).where(eq(coreSchema.storageNode.id, 'node-b')))[0]

		it('one follower pass copies the blob byte-identical and reports nothing missing', async () => {
			const payload = crypto.randomBytes(200_000)
			const written = await writeOnA(payload)
			await arrange([{ storagePath: written.storagePath, size: written.size }])
			const follower = makeFollower()

			await follower['reconcile'](baseUrl, new AbortController().signal)

			expect(await fs.promises.readFile(path.join(dirB, written.storagePath)))
				.toEqual(await fs.promises.readFile(path.join(dirA, written.storagePath)))
			expect(follower.status.missingBlobs).toBe(0)
			const row = await nodeRow()
			expect(row.missingBlobs).toBe(0)
			expect(row.oldestMissingAt).toBeNull()
			expect(row.lastReconcileAt).toBeInstanceOf(Date)
		})

		it('keeps a blob missing when its size disagrees with the row, and reports it', async () => {
			const written = await writeOnA(crypto.randomBytes(100))
			await arrange([{ storagePath: written.storagePath, size: written.size + 5 }])
			const follower = makeFollower()

			await follower['reconcile'](baseUrl, new AbortController().signal)

			expect(await storageB.exists(written.storagePath)).toBe(false)
			expect(follower.status.missingBlobs).toBe(1)
			const row = await nodeRow()
			expect(row.missingBlobs).toBe(1)
			expect(row.oldestMissingAt).toBeInstanceOf(Date)
		})

		it('skips a row whose blob the leader no longer has', async () => {
			const guid = crypto.randomUUID()
			await arrange([{ storagePath: `${guid.slice(0, 2)}/${guid.slice(2, 4)}/${guid}`, size: 10 }])
			const follower = makeFollower()

			await follower['reconcile'](baseUrl, new AbortController().signal)

			expect(follower.status.missingBlobs).toBe(0)
		})

		it('ignores rows whose path is not in the generated format', async () => {
			await arrange([{ storagePath: 'test/legacy-blob', size: 10 }])
			const follower = makeFollower()

			await follower['reconcile'](baseUrl, new AbortController().signal)

			expect(follower.status.missingBlobs).toBe(0)
		})

		it('the incremental pass picks up a row created after the reconcile', async () => {
			await arrange([])
			const follower = makeFollower()
			await follower['reconcile'](baseUrl, new AbortController().signal)

			const written = await writeOnA(crypto.randomBytes(500))
			const bucket = await seed().bucket()
			await seed().object({ bucketGuid: bucket.guid, key: 'late', storagePath: written.storagePath, size: written.size })
			await follower['incremental'](baseUrl, new AbortController().signal)

			expect(await storageB.exists(written.storagePath)).toBe(true)
		})

		it('the running loop follows the leader found in the database', async () => {
			const written = await writeOnA(crypto.randomBytes(300))
			await arrange([{ storagePath: written.storagePath, size: written.size }])
			const follower = makeFollower()

			follower.start()
			for (let i = 0; i < 50 && !(await storageB.exists(written.storagePath)); i++) await new Promise((r) => setTimeout(r, 50))
			await follower.stop()

			expect(await storageB.exists(written.storagePath)).toBe(true)
		})

		it('peer fetch finds the blob on another node, skipping one that is down', async () => {
			const written = await writeOnA(crypto.randomBytes(400))
			const s = seed()
			await s.storageNode({ id: 'node-a', internalUrl: baseUrl })
			await s.storageNode({ id: 'node-c', internalUrl: 'http://127.0.0.1:1', heartbeatAt: new Date() })
			await s.storageNode({ id: 'node-b' })
			const transfer = new ReplicationTransferService(auth, storageB, 500)
			const peers = new ReplicationPeerFetchService(config('node-b'), provider(), transfer)

			await expect(peers.fetchFromPeers(written.storagePath, written.size)).resolves.toBe(true)
			expect(await storageB.exists(written.storagePath)).toBe(true)

			const guid = crypto.randomUUID()
			await expect(peers.fetchFromPeers(`${guid.slice(0, 2)}/${guid.slice(2, 4)}/${guid}`, 5)).resolves.toBe(false)
		})
	})
})
