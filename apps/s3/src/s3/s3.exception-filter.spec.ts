import { ArgumentsHost } from '@nestjs/common'
import { ReplicationTypes } from '@storage/domains/replication'

import { S3ExceptionFilter } from './s3.exception-filter'

const makeRes = (headersSent = false) => {
	const res = { headersSent, locals: {} as Record<string, unknown>, setHeader: jest.fn(), status: jest.fn(), type: jest.fn(), send: jest.fn(), end: jest.fn(), destroy: jest.fn() }
	res.status.mockReturnValue(res)
	res.type.mockReturnValue(res)
	return res
}
const makeHost = (res: unknown) => ({ switchToHttp: () => ({ getResponse: () => res }) }) as unknown as ArgumentsHost
const wrapped = (cause: unknown) => Object.assign(new Error('Failed query'), { cause })

describe('S3ExceptionFilter', () => {
	beforeEach(() => {
		jest.clearAllMocks()
	})

	it('answers a failover error with ServiceUnavailable and Retry-After', () => {
		const res = makeRes()

		new S3ExceptionFilter().catch(wrapped(Object.assign(new Error('read-only'), { code: '25006' })), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(503)
		expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '1')
		expect(res.send).toHaveBeenCalledWith(expect.stringContaining('<Code>ServiceUnavailable</Code>'))
		expect(res.locals.s3ErrorCode).toBe('ServiceUnavailable')
	})

	it('answers BlobUnavailableError with ServiceUnavailable and Retry-After', () => {
		const res = makeRes()

		new S3ExceptionFilter().catch(new ReplicationTypes.BlobUnavailableError(), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(503)
		expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '1')
		expect(res.send).toHaveBeenCalledWith(expect.stringContaining('<Code>ServiceUnavailable</Code>'))
	})

	it('answers NotLeaderError with ServiceUnavailable and Retry-After', () => {
		const res = makeRes()

		new S3ExceptionFilter().catch(new ReplicationTypes.NotLeaderError(), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(503)
		expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '1')
		expect(res.send).toHaveBeenCalledWith(expect.stringContaining('<Code>ServiceUnavailable</Code>'))
	})

	it('answers a refused connection with ServiceUnavailable', () => {
		const res = makeRes()

		new S3ExceptionFilter().catch(wrapped(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(503)
	})

	it('still answers an unknown error with InternalError', () => {
		const res = makeRes()

		new S3ExceptionFilter().catch(new Error('bug'), makeHost(res))

		expect(res.status).toHaveBeenCalledWith(500)
		expect(res.send).toHaveBeenCalledWith(expect.stringContaining('<Code>InternalError</Code>'))
	})

	it('destroys the response once headers were sent', () => {
		const res = makeRes(true)

		new S3ExceptionFilter().catch(new Error('Connection terminated'), makeHost(res))

		expect(res.destroy).toHaveBeenCalled()
		expect(res.status).not.toHaveBeenCalled()
	})
})
