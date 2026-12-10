import net from 'node:net'
import getPort from 'get-port'

function probePort(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen({ port }, () => {
      const addr = server.address()
      const bound = typeof addr === 'object' && addr ? addr.port : port
      server.close(() => resolve(bound))
    })
  })
}

export async function getAvailablePort(startPort: number, range: number = 100) {
  const ports = Array.from({ length: range }, (_, i) => startPort + i)
  try {
    return await getPort({ port: ports })
  } catch {
    // Fallback if os.networkInterfaces() is denied in a restricted sandbox (e.g. Android SELinux)
    for (const port of [...ports, 0]) {
      try {
        return await probePort(port)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error
      }
    }
    throw new Error('No available ports found')
  }
}
