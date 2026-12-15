import { ExecutionContext } from '@nestjs/common'
import { ReplicationAuthService, ReplicationTypes } from '@storage/domains/replication'

import { ReplicationInternalGuard } from './replication.internal.guard'

const SECRET = 's'.repeat(32)
const PATH = '/internal/blobs/aa/bb/aabb0000-0000-0000-0000-000000000000'
const params = { a: 'aa', b: 'bb', uuid: 'aabb0000-0000-0000-0000-000000000000' }

const contextOf = (req: object) => ({ switchToHttp: () => ({ getRequest: () => req }) }) as unknown as ExecutionContext

describe('ReplicationInternalGuard', () => {
	const auth = new ReplicationAuthService(SECRET)
	const guard = new ReplicationInternalGuard(auth)

	it('admits a signed request', () => {
		const headers = auth.sign({ method: 'GET', path: PATH })

		expect(guard.canActivate(contextOf({ method: 'GET', params, headers }))).toBe(true)
	})

	it('rejects a request without signature headers', () => {
		expect(() => guard.canActivate(contextOf({ method: 'GET', params, headers: {} }))).toThrow(ReplicationTypes.UnauthorizedError)
	})

	it('rejects a signature made for another path', () => {
		const headers = auth.sign({ method: 'GET', path: '/internal/blobs/cc/dd/ccdd0000-0000-0000-0000-000000000000' })

		expect(() => guard.canActivate(contextOf({ method: 'GET', params, headers }))).toThrow(ReplicationTypes.UnauthorizedError)
	})

	it('rejects a GET signature replayed as HEAD', () => {
		const headers = auth.sign({ method: 'GET', path: PATH })

		expect(() => guard.canActivate(contextOf({ method: 'HEAD', params, headers }))).toThrow(ReplicationTypes.UnauthorizedError)
	})
})
