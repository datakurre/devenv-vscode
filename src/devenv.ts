import cp from 'child_process'
import { access, readFile, stat } from 'fs/promises'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import vscode from 'vscode'
import config from './config'

const execFile = promisify(cp.execFile)

/**
 * The real home directory from the OS passwd database, unaffected by a
 * corrupted or sandbox-set HOME environment variable (e.g. /homeless-shelter).
 */
const realHome = os.userInfo().homedir

/**
 * Standard binary directories that are often absent from PATH when VS Code is
 * launched as a GUI application rather than from a terminal.  The list covers:
 *   - per-user Nix profiles (classic and nix-darwin)
 *   - system-wide Nix default profile
 *   - NixOS wrappers before NixOS / nix-darwin system packages
 *   - Homebrew on Apple Silicon and Intel Macs
 *   - standard system locations that GUI apps on macOS routinely miss
 */
const extraPaths = [
	path.join(realHome, '.nix-profile', 'bin'),
	`/etc/profiles/per-user/${os.userInfo().username}/bin`,
	'/nix/var/nix/profiles/default/bin',
	'/run/wrappers/bin',
	'/run/current-system/sw/bin',
	'/opt/homebrew/bin',
	'/opt/homebrew/sbin',
	'/usr/local/bin',
	'/usr/bin',
	'/bin',
]

/**
 * Returns an augmented PATH that prepends well-known Nix binary directories to
 * the current PATH.  This ensures that `devenv` and tools it depends on (e.g.
 * `git`) can be found even when VS Code is launched as a GUI app without the
 * Nix profile sourced.  On NixOS, wrapper binaries must precede system binaries
 * so commands such as `sudo` resolve to their setuid wrappers.
 */
export function augmentedPath(): string {
	const current = process.env['PATH'] ?? ''
	const extra = config.path.nixBinPaths.get()
	const prepend = [...extra, ...extraPaths].join(path.delimiter)
	return `${prepend}${path.delimiter}${current}`
}

export class CommandNotFoundError extends Error {
	constructor(public readonly path: string) {
		super(`${path}: command not found`)
	}
}

export type Data = Map<string, string | null>

export type Stdio = {
	stdout: string
	stderr: string
}

/**
 * Returns the working directory for devenv commands.
 *
 * NOTE: Only the first workspace folder is considered. Multi-root workspace
 * support is not implemented; use the `cwdOverride` parameter on individual
 * commands when a different folder is needed.
 */
export function cwd(): string {
	return vscode.workspace.workspaceFolders?.[0].uri.fsPath ?? realHome
}

/**
 * Parses a `.env` file in `root` and returns the key/value pairs.
 * Supports `KEY=VALUE` and `export KEY=VALUE` lines; ignores comments and
 * blank lines.  Surrounding single- or double-quotes are stripped from values.
 * Returns an empty object when the file does not exist or cannot be read.
 *
 * Exported only for use in argument interpolation and unit tests; do not use
 * this to influence the environment passed to devenv child processes.
 */
export async function parseDotEnv(root: string): Promise<NodeJS.ProcessEnv> {
	const result: NodeJS.ProcessEnv = {}
	try {
		const content = await readFile(path.join(root, '.env'), 'utf8')
		for (const line of content.split('\n')) {
			const trimmed = line.trim()
			if (!trimmed || trimmed.startsWith('#')) continue
			const stripped = trimmed.startsWith('export ') ? trimmed.slice(7) : trimmed
			const eqIdx = stripped.indexOf('=')
			if (eqIdx === -1) continue
			const key = stripped.slice(0, eqIdx).trim()
			let val = stripped.slice(eqIdx + 1).trim()
			if (
				(val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'"))
			) {
				val = val.slice(1, -1)
			}
			if (key) result[key] = val
		}
	} catch {
		// .env file does not exist or is not readable — skip
	}
	return result
}

/**
 * Replaces `$VAR` and `${VAR}` placeholders in `str` with values from `env`.
 * Unknown variables are substituted with an empty string.
 *
 * Exported only for argument interpolation and unit tests.
 */
export function interpolate(str: string, env: NodeJS.ProcessEnv): string {
	return str.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced, bare) => {
		const key: string = braced ?? bare
		return env[key] ?? ''
	})
}

async function devenv(
	args: string[],
	env?: NodeJS.ProcessEnv,
	cwdOverride?: string,
): Promise<Stdio> {
	const root = cwdOverride ?? cwd()
	const dotEnv = await parseDotEnv(root)
	// Shell env takes precedence over .env file values
	const interpolationEnv: NodeJS.ProcessEnv = { ...dotEnv, ...process.env }
	const extraArgs = config.extraArgs
		.get()
		.map((arg) => interpolate(arg, interpolationEnv))
	const options: cp.ExecOptionsWithStringEncoding = {
		encoding: 'utf8',
		cwd: root,
		env: {
			...process.env,
			HOME: realHome,
			PATH: augmentedPath(),
			...env,
			...config.extraEnv.get(),
		},
	}
	const command = config.path.executable.get()
	try {
		return await execFile(command, [...extraArgs, ...args], options)
	} catch (e) {
		if (
			e instanceof Error &&
			'path' in e &&
			'code' in e &&
			e.path === command &&
			(e.code === 'ENOENT' || e.code === 'EACCES')
		) {
			throw new CommandNotFoundError(command)
		}
		throw e
	}
}

export async function test(): Promise<void> {
	await devenv(['version'])
}

export async function exists(cwdOverride?: string): Promise<boolean> {
	const root = cwdOverride ?? cwd()
	try {
		await access(path.join(root, 'devenv.nix'))
		return true
	} catch {
		return false
	}
}

/**
 * Reads the `profile` field from `devenv.local.yaml` or `devenv.yaml` in the
 * given directory.  `devenv.local.yaml` takes precedence.
 * Returns `undefined` when neither file defines a profile.
 */
export async function readProfile(root: string): Promise<string | undefined> {
	for (const filename of ['devenv.local.yaml', 'devenv.yaml']) {
		try {
			const content = await readFile(path.join(root, filename), 'utf8')
			const match = content.match(/^profile:\s*(\S+)/m)
			if (match) return match[1]
		} catch {
			// file does not exist or is not readable — try next
		}
	}
	return undefined
}

export async function dump(cwdOverride?: string): Promise<Data> {
	const root = cwdOverride ?? cwd()
	const configProfile = config.profile.get()
	const profile = configProfile ?? (await readProfile(root))
	const printDevEnvArgs = profile
		? [`--profile=${profile}`, 'print-dev-env', '--json']
		: ['print-dev-env', '--json']
	const { stdout } = await devenv(printDevEnvArgs, undefined, cwdOverride)
	const data = parse(stdout)
	// Filter out keys that come from the user's extraEnv configuration.
	// These are injected into the devenv child process but should not be
	// treated as part of the devenv-managed environment.
	const extra = config.extraEnv.get()
	for (const key of Object.keys(extra)) {
		data.delete(key)
	}

	// Manually inject VIRTUAL_ENV and PATH for python venv, since tasks are not evaluated by print-dev-env --json
	if (!data.has('VIRTUAL_ENV')) {
		const statePath = data.get('DEVENV_STATE') ?? path.join(root, '.devenv', 'state')
		const venvPath = path.join(statePath, 'venv')
		try {
			const st = await stat(venvPath)
			if (st.isDirectory()) {
				data.set('VIRTUAL_ENV', venvPath)
				const currentPath = data.get('PATH')
				if (currentPath) {
					data.set('PATH', `${venvPath}/bin${path.delimiter}${currentPath}`)
				}
			}
		} catch {
			// does not exist, ignore
		}
	}

	return data
}

type VariableEntry =
	| { type: 'exported'; value: string }
	| { type: 'unset' }
	| { type: 'var' | 'array' | 'unknown' }

/**
 * Parses `devenv print-dev-env --json` output into the environment applied by
 * the extension.  Exported for unit tests.
 */
export function parse(stdout: string): Data {
	if (!stdout) return new Map()
	const record = JSON.parse(stdout) as { variables: Record<string, VariableEntry> }
	const entries: [string, string | null][] = []
	for (const [key, entry] of Object.entries(record.variables)) {
		if (isInternal(key)) continue
		if (key === 'PATH' && entry.type === 'exported') {
			// Devenv's PATH contains only Nix store paths for the declared packages plus stdenv tools.
			// We pass this path to the extension host, which will prepend it to the terminal's PATH.
			// To ensure GUI apps find git, we also include the extraPaths.
			const extra = config.path.nixBinPaths.get()
			const extraPrepends = [...extra, ...extraPaths].join(path.delimiter)
			const merged = `${entry.value}${path.delimiter}${extraPrepends}`
			entries.push(['PATH', merged])
			continue
		}
		if (entry.type === 'exported') {
			entries.push([key, entry.value])
		} else if (entry.type === 'unset') {
			entries.push([key, null])
		} else {
			// 'var' | 'array' | 'unknown' — not exported to the environment; skip.
			// If devenv adds a new type the TypeScript compiler will flag this
			// cast and the exhaustive comment serves as a change-surface marker.
			const _exhaustive: { type: 'var' | 'array' | 'unknown' } = entry
			void _exhaustive
		}
	}
	return new Map(entries)
}

/**
 * Variables that are set by the Nix build sandbox and must never be applied to
 * a live VS Code / terminal session.  Applying them causes breakage such as:
 *   - HOME=/homeless-shelter  → mkdir/touch errors, git failures
 *   - SHELL from stdenv       → devenv shell starts the wrong shell
 *   - TMP/TMPDIR pointing at a non-existent sandbox directory
 *   - TZ=UTC                  → terminal dates ignore the user's local timezone
 *   - TERM from stdenv        → overwrites the terminal emulator's value
 *
 * PATH is handled separately in parse(): devenv's PATH entries are prepended
 * to the real system PATH rather than replacing it wholesale.
 *
 * The list mirrors what the Nix stdenv sets unconditionally for every
 * derivation and what devenv strips when exporting its delta.
 */
const sandboxVariables = new Set([
	'HOME',
	'SHELL',
	'TERM',
	'TMP',
	'TMPDIR',
	'TEMP',
	'TEMPDIR',
	'TZ',
	'NIX_BUILD_TOP',
	'NIX_LOG_FD',
	'NIX_STORE',
	'builder',
	'name',
	'out',
	'outputs',
	'src',
	'system',
	'__ETC_PROFILE_SOURCED',
	'__structuredAttrs',
])

export function isInternal(key: string) {
	if (key === 'DEVENV_ROOT' || key === 'DEVENV_STATE' || key === 'DEVENV_DOTFILE') {
		return false
	}
	return (
		sandboxVariables.has(key) ||
		key.startsWith('DEVENV_') ||
		key.startsWith('NIX') ||
		key.startsWith('passAsFile')
	)
}

/**
 * Returns the paths to watch for changes that should trigger a reload.
 * devenv uses devenv.nix, devenv.yaml, devenv.lock, and optional local overrides.
 */
export function watchedPaths(root: string): string[] {
	return [
		`${root}/devenv.nix`,
		`${root}/devenv.yaml`,
		`${root}/devenv.lock`,
		`${root}/devenv.local.nix`,
		`${root}/devenv.local.yaml`,
	]
}
