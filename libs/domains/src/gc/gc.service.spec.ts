import { SchedulerRegistry } from '@nestjs/schedule'
import { DbProvider } from '@storage/database'

import { ObjectsService } from '../objects/objects.service'
import { ReplicationRoleService } from '../replication/replication.role.service'
import { ReplicationTypes } from '../replication/replication.types'
import { StorageService } from '../storage/storage.service'
import { GcService } from './gc.service'
import { GcTypes } from './gc.types'

const config: GcTypes.Config = { enabled: true, cron: '0 3 * * *', multipartMaxAgeHours: 24, blobMinAgeHours: 6 }

const HOUR_MS = 60 * 60 * 1000
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS)
const entry = (storagePath: string, modifiedAt: Date, size = 10) => ({ storagePath, modifiedAt, size })

function* entries(...items: ReturnType<typeof entry>[]) {
	for (const item of items) yield item
}

const mockStorage = { listBlobs: jest.fn(), listTempFiles: jest.fn(), delete: jest.fn() }
const mockObjects = { abortMultipartUpload: jest.fn() }
const mockRole = { role: ReplicationTypes.Role.disabled }

describe('GcService', () => {
	let service: GcService
	let abort: jest.SpyInstance

	beforeEach(() => {
		jest.clearAllMocks()
		mockRole.role = ReplicationTypes.Role.disabled
		mockStorage.listBlobs.mockImplementation(() => entries())
		mockStorage.listTempFiles.mockImplementation(() => entries())
		mockStorage.delete.mockResolvedValue(undefined)

		service = new GcService(
			config,
			{ core: {} } as unknown as DbProvider,
			mockStorage as unknown as StorageService,
			mockObjects as unknown as ObjectsService,
			{} as SchedulerRegistry,
			mockRole as unknown as ReplicationRoleService,
		)
		abort = jest.spyOn(service as never, 'abortAbandonedUploads').mockResolvedValue(2 as never)
		jest.spyOn(service as never, 'referencedStoragePaths').mockResolvedValue(new Set(['aa/bb/kept']) as never)
	})

	describe('per role', () => {
		it.each([
			ReplicationTypes.Role.disabled,
			ReplicationTypes.Role.leader,
		])('does the full sweep as %s: aborts uploads and removes orphans', async (role) => {
			mockRole.role = role
			mockStorage.listBlobs.mockImplementation(() => entries(entry('aa/bb/orphan', hoursAgo(10)), entry('aa/bb/kept', hoursAgo(10))))

			const result = await service.collect()

			expect(abort).toHaveBeenCalledTimes(1)
			expect(result).toEqual(expect.objectContaining({ abortedUploads: 2, deletedBlobs: 1, reclaimedBytes: 10 }))
			expect(mockStorage.delete).toHaveBeenCalledWith('aa/bb/orphan')
		})

		it('sweeps only its own orphans as follower: no upload is aborted, the age margin still applies', async () => {
			mockRole.role = ReplicationTypes.Role.follower
			mockStorage.listBlobs.mockImplementation(() => entries(
				entry('aa/bb/orphan', hoursAgo(10)),
				entry('aa/bb/young', hoursAgo(1)),
				entry('aa/bb/kept', hoursAgo(10)),
			))

			const result = await service.collect()

			expect(abort).not.toHaveBeenCalled()
			expect(mockObjects.abortMultipartUpload).not.toHaveBeenCalled()
			expect(result).toEqual(expect.objectContaining({ abortedUploads: 0, deletedBlobs: 1, skippedYoungBlobs: 1 }))
			expect(mockStorage.delete).toHaveBeenCalledTimes(1)
			expect(mockStorage.delete).toHaveBeenCalledWith('aa/bb/orphan')
		})

		it('decides once, at the start of the run', async () => {
			mockRole.role = ReplicationTypes.Role.follower
			mockStorage.listBlobs.mockImplementation(() => {
				mockRole.role = ReplicationTypes.Role.leader
				return entries()
			})

			await service.collect()

			expect(abort).not.toHaveBeenCalled()
		})
	})

	describe('temp files of interrupted downloads', () => {
		it('removes those older than an hour and keeps fresher ones, for every role', async () => {
			mockRole.role = ReplicationTypes.Role.follower
			mockStorage.listTempFiles.mockImplementation(() => entries(
				entry('aa/bb/old.tmp-x', hoursAgo(2)),
				entry('aa/bb/fresh.tmp-y', new Date(Date.now() - 10 * 60 * 1000)),
			))

			const result = await service.collect()

			expect(result.deletedTempFiles).toBe(1)
			expect(mockStorage.delete).toHaveBeenCalledWith('aa/bb/old.tmp-x')
			expect(mockStorage.delete).not.toHaveBeenCalledWith('aa/bb/fresh.tmp-y')
		})

		it('never treats a temp file as an orphaned blob (it is not listed with the blobs)', async () => {
			mockStorage.listTempFiles.mockImplementation(() => entries(entry('aa/bb/old.tmp-x', hoursAgo(3))))

			const result = await service.collect()

			expect(result).toEqual(expect.objectContaining({ deletedBlobs: 0, deletedTempFiles: 1 }))
		})

		it('carries on when one deletion fails', async () => {
			mockStorage.listTempFiles.mockImplementation(() => entries(entry('aa/bb/one.tmp-x', hoursAgo(3)), entry('aa/bb/two.tmp-y', hoursAgo(3))))
			mockStorage.delete.mockRejectedValueOnce(new Error('EACCES')).mockResolvedValue(undefined)
			jest.spyOn(service['logger'], 'error').mockImplementation()

			const result = await service.collect()

			expect(result.deletedTempFiles).toBe(1)
		})
	})
})
