import { ReplicationTypes } from './replication.types'

const valid = {
	REPLICATION_ENABLED: 'true',
	STORAGE_NODE_ID: 'storage-0',
	REPLICATION_INTERNAL_URL: 'http://storage-0.storage-internal:10420',
	REPLICATION_SECRET: 'x'.repeat(32),
}

describe('ReplicationTypes.parseConfig', () => {
	it('is disabled by default and does not validate anything', () => {
		expect(ReplicationTypes.parseConfig({})).toEqual(expect.objectContaining({
			enabled: false, leaseTtlSeconds: 15, pullConcurrency: 4, handoverTimeoutSeconds: 120, port: 10420,
		}))
		expect(() => ReplicationTypes.parseConfig({ REPLICATION_SECRET: 'short', STORAGE_NODE_ID: 'BAD ID' })).not.toThrow()
	})

	it('accepts a complete setup and applies the defaults', () => {
		expect(ReplicationTypes.parseConfig(valid)).toEqual({
			enabled: true,
			nodeId: 'storage-0',
			internalUrl: valid.REPLICATION_INTERNAL_URL,
			secret: valid.REPLICATION_SECRET,
			leaseTtlSeconds: 15,
			pullConcurrency: 4,
			pullIntervalSeconds: 5,
			reconcileIntervalSeconds: 300,
			handoverTimeoutSeconds: 120,
			port: 10420,
			kubernetesLabel: { enabled: false, key: 'storage/role', podName: '', podNamespace: '' },
		})
	})

	it('reads the Kubernetes label settings', () => {
		const config = ReplicationTypes.parseConfig({
			...valid,
			REPLICATION_KUBERNETES_LABEL: 'true',
			REPLICATION_KUBERNETES_LABEL_KEY: 'example.com/leader',
			POD_NAME: 'storage-0',
			POD_NAMESPACE: 'prod',
		})
		expect(config.kubernetesLabel).toEqual({ enabled: true, key: 'example.com/leader', podName: 'storage-0', podNamespace: 'prod' })
	})

	it('builds the in-cluster API address from the injected environment', () => {
		expect(ReplicationTypes.kubernetesApi({}).baseUrl).toBe('https://kubernetes.default.svc')
		expect(ReplicationTypes.kubernetesApi({ KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' }).baseUrl).toBe('https://10.0.0.1:443')
		expect(ReplicationTypes.kubernetesApi({ KUBERNETES_SERVICE_HOST: 'fd00::1', KUBERNETES_SERVICE_PORT: '443' }).baseUrl).toBe('https://[fd00::1]:443')
	})

	it('refuses the pod label without replication', () => {
		expect(() => ReplicationTypes.parseConfig({ REPLICATION_KUBERNETES_LABEL: 'true', POD_NAME: 'storage-0' })).toThrow()
	})

	it('reads the tunables', () => {
		const config = ReplicationTypes.parseConfig({
			...valid,
			REPLICATION_LEASE_TTL_SECONDS: '30',
			REPLICATION_PULL_CONCURRENCY: '8',
			REPLICATION_HANDOVER_TIMEOUT_SECONDS: '60',
			REPLICATION_PULL_INTERVAL_SECONDS: '2',
			REPLICATION_RECONCILE_INTERVAL_SECONDS: '600',
			REPLICATION_PORT: '9999',
		})
		expect(config).toEqual(expect.objectContaining({
			leaseTtlSeconds: 30, pullConcurrency: 8, pullIntervalSeconds: 2, reconcileIntervalSeconds: 600, handoverTimeoutSeconds: 60, port: 9999,
		}))
	})

	it.each([
		['node id missing', { STORAGE_NODE_ID: '' }],
		['node id upper-case', { STORAGE_NODE_ID: 'Storage-0' }],
		['node id with a slash', { STORAGE_NODE_ID: 'a/b' }],
		['node id starting with a dot', { STORAGE_NODE_ID: '.a' }],
		['node id too long', { STORAGE_NODE_ID: 'a'.repeat(64) }],
		['internal url missing', { REPLICATION_INTERNAL_URL: '' }],
		['internal url not absolute', { REPLICATION_INTERNAL_URL: 'storage-0:10420' }],
		['secret missing', { REPLICATION_SECRET: '' }],
		['secret too short', { REPLICATION_SECRET: 'x'.repeat(31) }],
		['ttl below the minimum', { REPLICATION_LEASE_TTL_SECONDS: '4' }],
		['ttl not a number', { REPLICATION_LEASE_TTL_SECONDS: 'soon' }],
		['pull concurrency zero', { REPLICATION_PULL_CONCURRENCY: '0' }],
		['pull interval zero', { REPLICATION_PULL_INTERVAL_SECONDS: '0' }],
		['reconcile interval below one', { REPLICATION_RECONCILE_INTERVAL_SECONDS: '0.5' }],
		['port out of range', { REPLICATION_PORT: '70000' }],
		['pod label without POD_NAME', { REPLICATION_KUBERNETES_LABEL: 'true' }],
		['pod label key invalid', { REPLICATION_KUBERNETES_LABEL: 'true', POD_NAME: 'storage-0', REPLICATION_KUBERNETES_LABEL_KEY: 'a b' }],
	])('throws when enabled and %s', (_name, override) => {
		expect(() => ReplicationTypes.parseConfig({ ...valid, ...override })).toThrow()
	})
})
