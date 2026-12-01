// The git binary a call spawns: on win32, Git for Windows' cmd\git.exe launcher is replaced by the git.exe it starts
// when that exists (its folder and usr\bin go first on PATH); everything else is spawned as configured.
import { describe, expect, it } from 'vitest'
import { directGitBinary, resolveGitBinary } from '../../../src/core/git/binary.ts'

const ROOT = 'C:\\Program Files\\Git'
const files = (...paths: string[]): ((p: string) => boolean) => {
  const set = new Set(paths.map((p) => p.toLowerCase()))
  return (p) => set.has(p.toLowerCase())
}
const LAUNCHER = `${ROOT}\\cmd\\git.exe`
const BINARY = `${ROOT}\\mingw64\\bin\\git.exe`
const DIRECT = { executable: BINARY, pathPrepend: [`${ROOT}\\mingw64\\bin`, `${ROOT}\\usr\\bin`] }

describe('directGitBinary', () => {
  it('maps cmd\\git.exe and bin\\git.exe to mingw64\\bin\\git.exe when it exists', () => {
    expect(directGitBinary(LAUNCHER, files(LAUNCHER, BINARY))).toEqual(DIRECT)
    expect(directGitBinary(`${ROOT}\\bin\\git.exe`, files(BINARY))).toEqual(DIRECT)
    // Case does not matter on Windows.
    expect(directGitBinary('c:\\program files\\git\\CMD\\GIT.EXE', files(BINARY))?.executable).toBe(
      'c:\\program files\\git\\mingw64\\bin\\git.exe',
    )
  })

  it('finds the ARM64 and 32-bit layouts', () => {
    const arm = `${ROOT}\\clangarm64\\bin\\git.exe`
    expect(directGitBinary(LAUNCHER, files(arm))).toEqual({
      executable: arm,
      pathPrepend: [`${ROOT}\\clangarm64\\bin`, `${ROOT}\\usr\\bin`],
    })
    expect(directGitBinary(LAUNCHER, files(`${ROOT}\\mingw32\\bin\\git.exe`))?.executable).toBe(
      `${ROOT}\\mingw32\\bin\\git.exe`,
    )
  })

  it('keeps the launcher when the binary is missing, and leaves anything that is not a launcher alone', () => {
    expect(directGitBinary(LAUNCHER, files(LAUNCHER))).toBeNull()
    // Already the binary (its folder is also named bin).
    expect(directGitBinary(BINARY, files(BINARY))).toBeNull()
    // A shim (Scoop) or another name.
    expect(directGitBinary('C:\\Users\\me\\scoop\\shims\\git.exe', files(BINARY))).toBeNull()
    expect(directGitBinary(`${ROOT}\\cmd\\git-gui.exe`, files(BINARY))).toBeNull()
  })
})

describe('resolveGitBinary', () => {
  const PATH = `C:\\Windows\\System32;${ROOT}\\cmd;C:\\tools`

  it('a bare name is looked up on PATH like the spawn does (.com then .exe per folder, never .cmd)', () => {
    expect(
      resolveGitBinary('git', { platform: 'win32', pathValue: PATH, isFile: files(LAUNCHER, BINARY) }),
    ).toEqual(DIRECT)
    expect(
      resolveGitBinary('git.exe', { platform: 'win32', pathValue: PATH, isFile: files(LAUNCHER, BINARY) }),
    ).toEqual(DIRECT)
    // A git.cmd earlier on PATH is not what the spawn runs: the launcher after it still is.
    expect(
      resolveGitBinary('git', {
        platform: 'win32',
        pathValue: `C:\\shims;${PATH}`,
        isFile: files('C:\\shims\\git.cmd', LAUNCHER, BINARY),
      }),
    ).toEqual(DIRECT)
    // Another git.exe earlier on PATH wins, and is spawned as configured.
    expect(
      resolveGitBinary('git', {
        platform: 'win32',
        pathValue: `C:\\other;${PATH}`,
        isFile: files('C:\\other\\git.exe', LAUNCHER, BINARY),
      }),
    ).toEqual({ executable: 'git', pathPrepend: [] })
    // Relative PATH entries are skipped; nothing found: as configured.
    expect(
      resolveGitBinary('git', { platform: 'win32', pathValue: 'cmd', isFile: files('cmd\\git.exe') }),
    ).toEqual({
      executable: 'git',
      pathPrepend: [],
    })
  })

  it('an absolute launcher path is mapped; anything else is spawned as configured', () => {
    expect(resolveGitBinary(LAUNCHER, { platform: 'win32', isFile: files(BINARY) })).toEqual(DIRECT)
    expect(resolveGitBinary('D:\\git-2.17\\cmd\\git.exe', { platform: 'win32', isFile: files() })).toEqual({
      executable: 'D:\\git-2.17\\cmd\\git.exe',
      pathPrepend: [],
    })
    expect(resolveGitBinary('mygit', { platform: 'win32', pathValue: PATH, isFile: files(BINARY) })).toEqual({
      executable: 'mygit',
      pathPrepend: [],
    })
  })

  it('POSIX: never mapped', () => {
    expect(resolveGitBinary('git', { platform: 'linux', pathValue: '/usr/bin', isFile: () => true })).toEqual(
      {
        executable: 'git',
        pathPrepend: [],
      },
    )
  })
})
