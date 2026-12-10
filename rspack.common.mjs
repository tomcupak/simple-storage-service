import fs from 'fs'
import { builtinModules, createRequire } from 'module'
import path from 'path'

const require = createRequire(import.meta.url)
const rootPackage = JSON.parse(fs.readFileSync('package.json', 'utf8'))

const packageName = (request) => {
	if (request.startsWith('.') || request.startsWith('node:') || path.isAbsolute(request)) return undefined
	const parts = request.split('/')
	return request.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

const installedVersion = (name) => {
	const dir = path.resolve('node_modules', name)
	return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version
}

/**
 * Emits `package.json` next to the bundle, listing exactly the node_modules packages the bundle
 * leaves external (requested at runtime) at their installed versions. The Docker runtime stages
 * `npm install` from it. Replaces generate-package-json-webpack-plugin, which is webpack-only.
 */
class GeneratePackageJsonPlugin {
	constructor(base) {
		this.base = base
	}

	apply(compiler) {
		const name = 'GeneratePackageJsonPlugin'
		const { Compilation, sources } = compiler.rspack
		compiler.hooks.thisCompilation.tap(name, (compilation) => {
			compilation.hooks.processAssets.tap({ name, stage: Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
				const { modules } = compilation.getStats().toJson({ all: false, modules: true, nestedModules: true })
				const requests = new Set()
				for (const mod of modules ?? []) {
					const match = /^external (?:[\w-]+ )?"(.+)"$/.exec(mod.identifier ?? '')
					if (match) requests.add(match[1])
				}
				const dependencies = {}
				for (const request of [...requests].sort()) {
					const pkg = packageName(request)
					if (!pkg || builtinModules.includes(pkg)) continue
					dependencies[pkg] = installedVersion(pkg)
				}
				compilation.emitAsset(
					'package.json',
					new sources.RawSource(JSON.stringify({ ...this.base, dependencies }, null, 2)),
				)
			})
		})
	}
}

/**
 * Nest's rspack builder spreads the project config over its defaults shallowly, so `output`,
 * `plugins` and `module` replace the defaults wholesale - hence a factory that extends them.
 */
export default (appName, version = '1.0.0') => (defaults) => ({
	output: {
		...defaults.output,
		path: path.resolve(`dist/apps/${appName}`),
		filename: 'main.js',
	},
	plugins: [
		...defaults.plugins,
		new GeneratePackageJsonPlugin({
			name: `storage/${appName}`,
			version,
			main: './main.js',
			engines: rootPackage.engines,
		}),
	],
	module: {
		...defaults.module,
		parser: {
			// swc strips type-only namespaces (`FooTypes`), so the `design:paramtypes` metadata
			// still imports a name that has no runtime export. The reference is typeof-guarded;
			// tsc (typeCheck) is what proves the import is real.
			javascript: { exportsPresence: false },
		},
	},
})
