import { ArgumentsHost } from '@nestjs/common'
import { ReplicationTypes } from '@storage/domains/replication'

import { ApiExceptionFilter } from './api.exception-filter'

const makeRes = (headersSent = false) => {
	const res = { headersSent, setHeader: jest.fn(), status: jest.fn(), json: jest.fn(), destroy: jest.fn() }
	res.status.mockReturnValue(res)
	return res
}
const makeHost = (res: unknown) => ({ switchToHttp: () => ({ getResponse: () => res }) }) as unknown as ArgumentsHost
const wrapped = (cause: unknown) => Object.assign(new Error('Failed query'), { cause })

describe('ApiExceptionFilter', () => {
	beforeEach(() => {
		jest.clearAllMocks()
	})

	it('answers a failover error with a retryable 503', () => {
		const res = makeRes()

		new ApiExceptionFilter().catch(wrapped(Object.assign(new Error('read-only'), { code: '25006' })), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(503)
		expect(res.json).toHaveBeenCalledWith({ code: 'service_unavailable' })
		expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '1')
	})

	it('answers NotLeaderError with a retryable 503 carrying its own code', () => {
		const res = makeRes()

		new ApiExceptionFilter().catch(new ReplicationTypes.NotLeaderError(), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(503)
		expect(res.json).toHaveBeenCalledWith({ code: 'service_unavailable' })
		expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '1')
	})

	it('answers BlobUnavailableError with a retryable 503', () => {
		const res = makeRes()

		new ApiExceptionFilter().catch(new ReplicationTypes.BlobUnavailableError(), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(503)
		expect(res.json).toHaveBeenCalledWith({ code: 'service_unavailable' })
		expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '1')
	})

	it('answers a dropped connection with 503', () => {
		const res = makeRes()

		new ApiExceptionFilter().catch(new Error('Connection terminated unexpectedly'), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(503)
	})

	it('still answers an unknown error with 500', () => {
		const res = makeRes()

		new ApiExceptionFilter().catch(new Error('bug'), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(500)
		expect(res.json).toHaveBeenCalledWith({ code: 'internal_error' })
	})

	it('destroys the response once headers were sent', () => {
		const res = makeRes(true)

		new ApiExceptionFilter().catch(wrapped(Object.assign(new Error('x'), { code: '57P01' })), makeHost(res))

		expect(res.destroy).toHaveBeenCalled()
		expect(res.status).not.toHaveBeenCalled()
	})
})
