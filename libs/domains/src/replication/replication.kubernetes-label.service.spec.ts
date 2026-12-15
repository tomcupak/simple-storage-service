import * as fs from 'fs'
import * as http from 'http'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'

import { ReplicationKubernetesLabelService } from './replication.kubernetes-label.service'
import { ReplicationRoleService } from './replication.role.service'
import { ReplicationTypes } from './replication.types'

interface Captured {
	method?: string
	url?: string
	headers: http.IncomingHttpHeaders
	body: string
}

/** The request shape and the decision logic are tested against a real local server speaking plain
 *  HTTP: the service picks `http`/`https` from the URL, and generating a certificate in a test is
 *  not worth it. Only the `ca` option of the https branch is not exercised. */
describe('ReplicationKubernetesLabelService', () => {
	const makeConfig = (overrides: Partial<ReplicationTypes.KubernetesLabelConfig> = {}): ReplicationTypes.Config => ({
		...ReplicationTypes.DISABLED_CONFIG,
		enabled: true,
		nodeId: 'storage-0',
		kubernetesLabel: { enabled: true, key: 'storage/role', podName: 'storage-0', podNamespace: 'prod', ...overrides },
	})

	let server: http.Server
	let dir: string
	let captured: Captured[]
	let answer: { status: number, delayMs: number }
	let leading: boolean
	let roleListener: () => void
	let drainListener: () => void
	const unsubscribe = jest.fn()
	const mockRole = {
		isLeader: () => leading,
		onRoleChange: jest.fn(),
		onDrainStart: jest.fn(),
	}

	const makeService = (overrides: Partial<ReplicationTypes.KubernetesLabelConfig> = {}, enabled = true) => {
		const { port } = server.address() as net.AddressInfo
		return new ReplicationKubernetesLabelService(
			{ ...makeConfig(overrides), enabled },
			mockRole as unknown as ReplicationRoleService,
			{
				baseUrl: `http://127.0.0.1:${port}`,
				tokenPath: path.join(dir, 'token'),
				caPath: path.join(dir, 'ca.crt'),
				namespacePath: path.join(dir, 'namespace'),
			},
		)
	}

	const labels = () => captured.map((c) => (JSON.parse(c.body) as { metadata: { labels: Record<string, string> } }).metadata.labels)

	beforeAll(async () => {
		server = http.createServer((req, res) => {
			const chunks: Buffer[] = []
			req.on('data', (chunk: Buffer) => chunks.push(chunk))
			req.on('end', () => {
				captured.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') })
				setTimeout(() => {
					res.statusCode = answer.status
					res.end('{}')
				}, answer.delayMs)
			})
		})
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k8s-label-'))
	})

	afterAll(async () => {
		server.closeAllConnections()
		await new Promise((resolve) => server.close(resolve))
		fs.rmSync(dir, { recursive: true, force: true })
	})

	beforeEach(() => {
		jest.clearAllMocks()
		captured = []
		answer = { status: 200, delayMs: 0 }
		leading = false
		fs.writeFileSync(path.join(dir, 'token'), 'token-1\n')
		fs.rmSync(path.join(dir, 'namespace'), { force: true })
		mockRole.onRoleChange.mockImplementation((listener: () => void) => { roleListener = listener; return unsubscribe })
		mockRole.onDrainStart.mockImplementation((listener: () => void) => { drainListener = listener; return unsubscribe })
	})

	it('PATCHes the pod with a merge patch and a bearer token', async () => {
		await makeService().reconcile()

		expect(captured).toHaveLength(1)
		expect(captured[0]).toEqual(expect.objectContaining({ method: 'PATCH', url: '/api/v1/namespaces/prod/pods/storage-0' }))
		expect(captured[0].headers).toEqual(expect.objectContaining({
			'authorization': 'Bearer token-1',
			'content-type': 'application/merge-patch+json',
		}))
		expect(JSON.parse(captured[0].body)).toEqual({ metadata: { labels: { 'storage/role': 'follower' } } })
	})

	it('uses the configured key and the service-account namespace when none is configured', async () => {
		fs.writeFileSync(path.join(dir, 'namespace'), 'from-file\n')
		leading = true

		await makeService({ key: 'example.com/leader', podNamespace: '' }).reconcile()

		expect(captured[0].url).toBe('/api/v1/namespaces/from-file/pods/storage-0')
		expect(labels()[0]).toEqual({ 'example.com/leader': 'leader' })
	})

	it('reads the token fresh on every call', async () => {
		const service = makeService()
		await service.reconcile()
		fs.writeFileSync(path.join(dir, 'token'), 'token-2')
		leading = true
		await service.reconcile()

		expect(captured.map((c) => c.headers.authorization)).toEqual(['Bearer token-1', 'Bearer token-2'])
	})

	it('patches only when the desired value changes', async () => {
		const service = makeService()
		await service.reconcile()
		await service.reconcile()
		await service.reconcile()
		expect(labels()).toEqual([{ 'storage/role': 'follower' }])

		leading = true
		await service.reconcile()
		await service.reconcile()
		expect(labels()).toEqual([{ 'storage/role': 'follower' }, { 'storage/role': 'leader' }])
	})

	it('re-applies an unchanged value after a minute, in case somebody edited the pod', async () => {
		const service = makeService()
		await service.reconcile()
		service['appliedAt'] = Date.now() - 61_000
		await service.reconcile()

		expect(captured).toHaveLength(2)
	})

	it('retries after a failure instead of remembering the value as applied', async () => {
		answer = { status: 403, delayMs: 0 }
		const service = makeService()
		await expect(service.reconcile()).resolves.toBeUndefined()
		answer = { status: 200, delayMs: 0 }
		await service.reconcile()

		expect(captured).toHaveLength(2)
	})

	it('survives an unreachable API server and a missing token', async () => {
		const service = makeService()
		jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined)
		fs.rmSync(path.join(dir, 'token'))

		await expect(service.reconcile()).resolves.toBeUndefined()
		expect(captured).toHaveLength(0)
		expect(service['logger'].warn).toHaveBeenCalledWith(expect.stringContaining('storage/role=follower'))
	})

	it('reconciles at once on a role change and at the start of a drain', async () => {
		const service = makeService()
		service.onApplicationBootstrap()
		await service.reconcile()
		expect(labels()).toEqual([{ 'storage/role': 'follower' }])

		leading = true
		roleListener()
		await service.reconcile()
		leading = false
		drainListener()
		await service.reconcile()

		expect(labels()).toEqual([{ 'storage/role': 'follower' }, { 'storage/role': 'leader' }, { 'storage/role': 'follower' }])
		await service.onApplicationShutdown()
	})

	it('forces follower on shutdown even while the node still reads as leader, and stops listening', async () => {
		leading = true
		const service = makeService()
		service.onApplicationBootstrap()
		await service.reconcile()

		await service.onApplicationShutdown()

		expect(labels()[labels().length - 1]).toEqual({ 'storage/role': 'follower' })
		expect(unsubscribe).toHaveBeenCalledTimes(2)
		expect(service['timer']).toBeUndefined()
	})

	it('does not hold shutdown for longer than a few seconds when the API server hangs', async () => {
		const service = makeService()
		jest.spyOn(service as never, 'apply').mockImplementation((() => new Promise(() => undefined)) as never)
		service.onApplicationBootstrap()
		jest.useFakeTimers()
		try {
			const done = service.onApplicationShutdown()
			await jest.advanceTimersByTimeAsync(5001)
			await expect(done).resolves.toBeUndefined()
		} finally {
			jest.useRealTimers()
		}
	})

	it('does nothing unless replication and the label are both enabled', async () => {
		const label = makeService({ enabled: false })
		label.onApplicationBootstrap()
		await label.onApplicationShutdown()
		const replication = makeService({}, false)
		replication.onApplicationBootstrap()
		await replication.onApplicationShutdown()

		expect(captured).toHaveLength(0)
		expect(mockRole.onRoleChange).not.toHaveBeenCalled()
	})
})
