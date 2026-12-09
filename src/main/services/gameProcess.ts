import { execFile, spawn, type ChildProcess } from 'child_process'
import { once } from 'events'
import { setTimeout as sleep } from 'timers/promises'

// Starting a game and closing it so that it gets to save.

// Windows hands a close request to the windows of the process it names, so
// that process has to be the game. Started through a shell it was cmd.exe: the
// request never arrived and every game ended up forced, without saving.
export async function startGame(file: string, args: string[]): Promise<ChildProcess> {
  try {
    return await started(spawn(file, args))
  } catch (error) {
    // The game wants administrator rights, and only the shell can ask for them.
    const needsShell = process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EACCES'
    if (!needsShell) throw error
    return started(spawn(`"${file}"`, args.map((arg) => `"${arg}"`), { shell: true }))
  }
}

async function started(child: ChildProcess): Promise<ChildProcess> {
  await once(child, 'spawn')
  return child
}

export const isRunning = (child: ChildProcess): boolean =>
  child.exitCode === null && child.signalCode === null

/** Asks the game to close, as if the player had, and waits for it to save. False if it's still open. */
export async function askToClose(child: ChildProcess, waitMs = 8000): Promise<boolean> {
  if (process.platform !== 'win32') {
    child.kill('SIGTERM')
    return waitForExit(child, waitMs)
  }
  if ((await taskkill(child)) && (await waitForExit(child, waitMs / 4))) return true
  // It may be a launcher, and the game the process it started. Not the first
  // choice: with /t a Unity game never gets the request, because its crash
  // handler can't be closed that way.
  await taskkill(child, '/t')
  return waitForExit(child, (waitMs * 3) / 4)
}

export async function forceClose(child: ChildProcess): Promise<boolean> {
  if (process.platform === 'win32') await taskkill(child, '/t', '/f')
  else child.kill('SIGKILL')
  return waitForExit(child, 2000)
}

function taskkill(child: ChildProcess, ...flags: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('taskkill', ['/pid', String(child.pid), ...flags], { windowsHide: true }, (error) =>
      resolve(error === null)
    )
  })
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (isRunning(child) && Date.now() < deadline) await sleep(50)
  return !isRunning(child)
}
