import fs from 'fs'
import path from 'path'
import { setTimeout as sleep } from 'timers/promises'

// Every installed game is one folder of the library. A new build is extracted
// next to it, in "<folder>.incoming", and only takes its place once complete:
//
//   1. <folder>          -> <folder>.previous
//   2. <folder>.incoming -> <folder>
//   3. <folder>.previous -> <folder>.discarded, which is then deleted
//
// If step 2 fails, step 1 is undone. If the computer goes off halfway,
// recoverLibrary() sorts it out at the next start: a .previous without its
// folder is the installed build, and everything else left over can go.
export const INCOMING = '.incoming'
const PREVIOUS = '.previous'
const DISCARDED = '.discarded'

/** One of the folders above. No game's folder looks like one: theirs never have a dot. */
export const isTransitional = (name: string): boolean =>
  [INCOMING, PREVIOUS, DISCARDED].some((suffix) => name.endsWith(suffix))

// Which game and build a folder holds. The window keeps its own list, but
// loses the build on a rescan; the folder keeps it, so an outdated build is
// always recognised as one.
const MARKER = '.boly-build.json'

export interface BuildMarker {
  gameId?: number
  buildKey?: string
}

/** Empty for installs made before the marker existed. */
export function readMarker(root: string): BuildMarker {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(root, MARKER), 'utf8'))
    const buildKey = typeof marker.buildKey === 'string' ? marker.buildKey : undefined
    // Until 1.15.2 the marker only had the build, but its key names the game:
    // builds/<game>/<build>/<file>.
    const gameId = Number(marker.gameId ?? buildKey?.match(/^builds\/(\d+)\//)?.[1])
    return { gameId: gameId || undefined, buildKey }
  } catch {
    return {}
  }
}

export function writeMarker(root: string, marker: BuildMarker): void {
  fs.writeFileSync(path.join(root, MARKER), JSON.stringify(marker))
}

/** Whether a folder is known to hold some other game. */
export function belongsToAnother(root: string, gameId: number): boolean {
  return (readMarker(root).gameId ?? gameId) !== gameId
}

// Where a game is installed: a folder named after it. The library rescan
// recognises older installs by that name (installFolderName in the window's
// gameRoutes.ts) — keep the two in step.
export function installFolder(library: string, gameId: number, gameName: string): string {
  const name = gameName.replace(/[^\w\sáéíóúÁÉÍÓÚñÑ]/g, '').trim()
  const folder = path.join(library, name)
  // Nothing left of the name ("数学") would be the library itself, and two
  // names can come out the same ("A+B", "AB"): the id tells them apart.
  if (!name || belongsToAnother(folder, gameId)) {
    return path.join(library, `${name || 'Game'} ${gameId}`)
  }
  return folder
}

/** Renames, waiting for whoever holds the files: an antivirus checking a new build, usually. */
export async function renameWhenFree(from: string, to: string, waitMs = 20_000): Promise<void> {
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      fs.renameSync(from, to)
      return
    } catch (error) {
      const held = ['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')
      if (!held || Date.now() > deadline) throw error
      await sleep(250)
    }
  }
}

export async function removeFolder(folder: string): Promise<void> {
  await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

/**
 * Puts the build waiting in "<root>.incoming" in place of the one in root, if
 * there is one. When it fails, the installed build is left as it was.
 */
export async function swapBuild(root: string, waitMs?: number): Promise<void> {
  const previous = root + PREVIOUS
  const replacing = fs.existsSync(root)
  if (replacing) {
    await removeFolder(previous)
    await renameWhenFree(root, previous, waitMs)
  }
  try {
    await renameWhenFree(root + INCOMING, root, waitMs)
  } catch (error) {
    if (replacing) await renameWhenFree(previous, root, waitMs)
    throw error
  }
  if (replacing) await discard(previous)
}

// Renamed before it's deleted: a build deleted halfway must never be taken for
// a .previous to put back. What can't be deleted now goes at the next start.
async function discard(previous: string): Promise<void> {
  const discarded = previous.slice(0, -PREVIOUS.length) + DISCARDED
  try {
    await removeFolder(discarded)
    await renameWhenFree(previous, discarded)
    await removeFolder(discarded)
  } catch (error) {
    console.error('The replaced build could not be deleted yet:', error)
  }
}

/**
 * Undoes what a crash or a power cut left halfway. Only for when nothing is
 * being installed: returns the folders put back and those left to delete.
 */
export function recoverLibrary(library: string): { restored: string[]; leftovers: string[] } {
  const restored: string[] = []
  const leftovers: string[] = []
  for (const name of fs.readdirSync(library).filter(isTransitional)) {
    const folder = path.join(library, name)
    const root = folder.slice(0, -path.extname(name).length)
    if (!name.endsWith(PREVIOUS) || fs.existsSync(root)) {
      leftovers.push(folder)
      continue
    }
    try {
      fs.renameSync(folder, root)
      restored.push(root)
    } catch (error) {
      console.error('Could not put back the installed build:', folder, error)
    }
  }
  return { restored, leftovers }
}
