const { spawn } = require('child_process')
const fs = require('fs')
const which = require('../libs/which')

function resolveFfmpegPath() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH
  }

  try {
    return which.sync('ffmpeg', { nothrow: true }) || 'ffmpeg'
  } catch {
    return 'ffmpeg'
  }
}

function startFfmpeg(args, options = {}) {
  const command = options.ffmpegPath || resolveFfmpegPath()
  const child = spawn(command, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env
  })

  let stderr = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk) => {
    stderr += chunk
    if (stderr.length > 20000) {
      stderr = stderr.slice(-20000)
    }
    options.onStderr?.(String(chunk), stderr)
  })

  return {
    child,
    getStderr: () => stderr
  }
}

function killProcess(child, signal = 'SIGKILL', timeoutMs = 1000) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }

    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // The process may have exited between the timeout and the kill call.
      }
      finish()
    }, timeoutMs)

    child.once('close', finish)
    try {
      child.kill(signal)
    } catch {
      finish()
    }
  })
}

module.exports = {
  resolveFfmpegPath,
  startFfmpeg,
  killProcess
}
