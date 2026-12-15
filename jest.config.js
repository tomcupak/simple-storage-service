const { pathsToModuleNameMapper } = require('ts-jest')
const { compilerOptions } = require('./tsconfig.json')

/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
	preset: 'ts-jest',
	testEnvironment: 'node',
	modulePaths: ['<rootDir>'],
	moduleNameMapper: pathsToModuleNameMapper(compilerOptions.paths, { prefix: '<rootDir>/' }),
	moduleFileExtensions: ['js', 'json', 'ts'],
	rootDir: '.',
	testRegex: '.*\\.spec\\.ts$',
	collectCoverageFrom: ['(apps|libs)/**/*.(t|j)s'],
	coverageDirectory: '<rootDir>/coverage',
	setupFiles: ['<rootDir>/jestSetEnvs.ts'],
	setupFilesAfterEnv: ['<rootDir>/jestSetupAfterEnv.ts'],
	// DB integration tests TRUNCATE between tests; with Postgres in a container on a slow (WSL)
	// disk, a checkpoint can hold one of those for several seconds - the 5 s default flaked.
	testTimeout: 15_000,
	detectOpenHandles: true,
	forceExit: true,
}
