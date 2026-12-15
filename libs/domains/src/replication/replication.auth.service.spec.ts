import { ReplicationAuthService } from './replication.auth.service'
import { ReplicationTypes } from './replication.types'

const SECRET = 's'.repeat(32)
const PATH = '/internal/blobs/aa/bb/aabb0000-0000-0000-0000-000000000000'
const NOW = new Date('2026-01-01T12:00:00Z')

describe('ReplicationAuthService', () => {
	const auth = new ReplicationAuthService(SECRET)

	const signed = (overrides: { method?: string, path?: string, now?: Date, secret?: string } = {}) =>
		new ReplicationAuthService(overrides.secret ?? SECRET).sign({
			method: overrides.method ?? 'GET',
			path: overrides.path ?? PATH,
			now: overrides.now ?? NOW,
		})

	const verify = (headers: Record<string, string>, overrides: { method?: string, path?: string, now?: Date } = {}) =>
		auth.verify({
			method: overrides.method ?? 'GET',
			path: overrides.path ?? PATH,
			timestamp: headers[ReplicationTypes.TIMESTAMP_HEADER],
			signature: headers[ReplicationTypes.SIGNATURE_HEADER],
			now: overrides.now ?? NOW,
		})

	it('accepts what it signed', () => {
		expect(() => verify(signed())).not.toThrow()
	})

	it('signs with the unix timestamp and a hex digest', () => {
		const headers = signed()

		expect(headers[ReplicationTypes.TIMESTAMP_HEADER]).toBe(String(NOW.getTime() / 1000))
		expect(headers[ReplicationTypes.SIGNATURE_HEADER]).toMatch(/^[0-9a-f]{64}$/)
	})

	it('rejects a signature made with another secret', () => {
		expect(() => verify(signed({ secret: 'o'.repeat(32) }))).toThrow(ReplicationTypes.UnauthorizedError)
	})

	it('rejects a tampered path', () => {
		expect(() => verify(signed(), { path: '/internal/blobs/aa/bb/aabb1111-0000-0000-0000-000000000000' }))
			.toThrow(ReplicationTypes.UnauthorizedError)
	})

	it('rejects a different method', () => {
		expect(() => verify(signed({ method: 'HEAD' }), { method: 'GET' })).toThrow(ReplicationTypes.UnauthorizedError)
	})

	it('rejects a timestamp too far from the clock, in either direction', () => {
		expect(() => verify(signed(), { now: new Date(NOW.getTime() + 301_000) })).toThrow(ReplicationTypes.UnauthorizedError)
		expect(() => verify(signed(), { now: new Date(NOW.getTime() - 301_000) })).toThrow(ReplicationTypes.UnauthorizedError)
		expect(() => verify(signed(), { now: new Date(NOW.getTime() + 300_000) })).not.toThrow()
	})

	it('rejects a re-stamped request: the timestamp is part of the signature', () => {
		const headers = signed({ now: new Date(NOW.getTime() - 400_000) })
		headers[ReplicationTypes.TIMESTAMP_HEADER] = String(NOW.getTime() / 1000)

		expect(() => verify(headers)).toThrow(ReplicationTypes.UnauthorizedError)
	})

	it.each([
		['missing signature', { signature: undefined }],
		['missing timestamp', { timestamp: undefined }],
		['non-numeric timestamp', { timestamp: 'now' }],
		['non-hex signature', { signature: 'zz' }],
		['short signature', { signature: 'ab' }],
	])('rejects %s', (_name, override) => {
		const headers = signed()
		expect(() => auth.verify({
			method: 'GET',
			path: PATH,
			timestamp: headers[ReplicationTypes.TIMESTAMP_HEADER],
			signature: headers[ReplicationTypes.SIGNATURE_HEADER],
			now: NOW,
			...override,
		})).toThrow(ReplicationTypes.UnauthorizedError)
	})
})
